"use strict";

// Shared behavioural contract for the Sessions + OneTimeStore namespaces of
// every real Store (memory / sqlite / postgres) — review-05 §2, review-50.
//
// One behaviour, no per-backend expectations and no skips: every case runs
// against every backend and asserts the same result. On top of the raw method
// contract this suite drives the REAL login-flow foundation (OAuth state replay
// guard and the CLI one-time confirmation) against the REAL store, so the
// foundation is proven wired to a real repository rather than only to the
// in-memory fixture.

const { describe, before, after, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { createSessionManager, createAesGcmSealer } = require("../../src/server/auth/session");
const { createOAuthStateFlow, createCliConfirmationFlow } = require("../../src/server/auth/login-flow");

const DAY_MS = 24 * 60 * 60 * 1000;

function iso(ms) {
  return new Date(ms).toISOString();
}

function baseSession(overrides = {}) {
  const now = Date.now();
  return {
    id: "sess_" + crypto.randomBytes(6).toString("hex"),
    tokenHash: "th_" + crypto.randomBytes(8).toString("hex"),
    csrfTokenHash: "cs_" + crypto.randomBytes(8).toString("hex"),
    accountId: "u1",
    issuedAt: iso(now),
    idleExpiresAt: iso(now + 60_000),
    absoluteExpiresAt: iso(now + DAY_MS),
    revokedAt: null,
    consumedAt: null,
    ...overrides
  };
}

function runSessionStoreContract({ label, make, skip = false }) {
  const describeFn = skip ? describe.skip : describe;

  describeFn(`${label}: Sessions and OneTimeStore contract`, () => {
    let env;
    before(async () => {
      env = await make();
    });
    after(async () => {
      if (env && typeof env.close === "function") await env.close();
    });

    describe("session repository", () => {
      it("refuses a duplicate id and a duplicate token hash", async () => {
        const first = baseSession();
        await env.sessions.create(first);
        await assert.rejects(() => env.sessions.create({ ...first, id: "other-" + crypto.randomBytes(4).toString("hex") }));
        await assert.rejects(() => env.sessions.create({ ...first, tokenHash: "different-" + crypto.randomBytes(4).toString("hex") }));
        assert.ok(await env.sessions.getById(first.id));
      });

      it("returns the stored record by token hash and by id", async () => {
        const record = baseSession();
        await env.sessions.create(record);
        const byHash = await env.sessions.getByTokenHash(record.tokenHash);
        assert.equal(byHash.id, record.id);
        assert.equal(byHash.revision, 0);
        assert.equal((await env.sessions.getById(record.id)).tokenHash, record.tokenHash);
        assert.equal(await env.sessions.getById("missing-" + crypto.randomBytes(4).toString("hex")), null);
        assert.equal(await env.sessions.getByTokenHash("missing-token-" + crypto.randomBytes(4).toString("hex")), null);
      });

      it("renews only with the current revision and never past the absolute deadline", async () => {
        const now = Date.now();
        const record = baseSession({
          issuedAt: iso(now),
          idleExpiresAt: iso(now + 60_000),
          absoluteExpiresAt: iso(now + DAY_MS)
        });
        await env.sessions.create(record);
        assert.equal(
          await env.sessions.renew({ id: record.id, expectedRevision: 99, idleExpiresAt: iso(now + 120_000), csrfTokenHash: null, now }),
          null,
          "a stale revision must not renew"
        );
        const updated = await env.sessions.renew({
          id: record.id,
          expectedRevision: 0,
          idleExpiresAt: iso(now + 120_000),
          csrfTokenHash: record.csrfTokenHash,
          now
        });
        assert.ok(updated);
        assert.equal(updated.revision, 1);
        assert.equal(updated.idleExpiresAt, iso(now + 120_000));
        assert.equal(
          await env.sessions.renew({ id: record.id, expectedRevision: 1, idleExpiresAt: iso(now + 10 * DAY_MS), csrfTokenHash: null, now }),
          null,
          "a renewal may never push the idle deadline past the absolute one"
        );
      });

      it("revokes idempotently and counts live sessions per account", async () => {
        const accountId = "bulk-" + crypto.randomBytes(4).toString("hex");
        const a = baseSession({ accountId });
        const b = baseSession({ accountId });
        await env.sessions.create(a);
        await env.sessions.create(b);
        assert.equal(await env.sessions.revoke({ id: a.id, at: iso(Date.now()) }), true);
        assert.equal(await env.sessions.revoke({ id: a.id, at: iso(Date.now()) }), false);
        assert.equal(await env.sessions.revokeByAccount({ accountId, at: iso(Date.now()) }), 1);
        assert.equal(await env.sessions.revokeByAccount({ accountId, at: iso(Date.now()) }), 0);
      });

      it("has exactly one winner for a one-time consume", async () => {
        const record = baseSession();
        await env.sessions.create(record);
        const first = await env.sessions.consumeOnce({ id: record.id, now: Date.now() });
        assert.ok(first);
        assert.ok(first.consumedAt);
        assert.equal(await env.sessions.consumeOnce({ id: record.id, now: Date.now() }), null);
      });

      it("prunes dead sessions in a bounded sweep and keeps live ones", async () => {
        const now = Date.now();
        const dead = baseSession({
          issuedAt: iso(now - 2 * DAY_MS),
          idleExpiresAt: iso(now - DAY_MS),
          absoluteExpiresAt: iso(now - DAY_MS)
        });
        const live = baseSession();
        await env.sessions.create(dead);
        await env.sessions.create(live);
        assert.ok((await env.sessions.pruneExpired({ now, limit: 100 })) >= 1);
        assert.equal(await env.sessions.getById(dead.id), null);
        assert.ok(await env.sessions.getById(live.id));
      });
    });

    describe("one-time flow store", () => {
      it("refuses a live duplicate and overwrites an expired record only when asked", async () => {
        const now = Date.now();
        const kind = "test-put";
        const digest = "d-" + crypto.randomBytes(6).toString("hex");
        assert.deepEqual(await env.oneTime.put({ kind, digest, now, record: { expiresAt: iso(now + 60_000) } }), { created: true });
        assert.deepEqual(await env.oneTime.put({ kind, digest, now, record: { expiresAt: iso(now + 60_000) } }), { created: false });
        assert.deepEqual(
          await env.oneTime.put({ kind, digest, now, overwriteExpired: true, record: { expiresAt: iso(now + 60_000) } }),
          { created: false }
        );
        const expired = "e-" + crypto.randomBytes(6).toString("hex");
        await env.oneTime.put({ kind, digest: expired, now, record: { expiresAt: iso(now - 1000) } });
        assert.deepEqual(await env.oneTime.put({ kind, digest: expired, now, record: { expiresAt: iso(now + 60_000) } }), { created: false });
        assert.deepEqual(
          await env.oneTime.put({ kind, digest: expired, now: now + 1, overwriteExpired: true, record: { expiresAt: iso(now + 60_000) } }),
          { created: true }
        );
      });

      it("reserves capacity atomically by scope and in total", async () => {
        const now = Date.now();
        const kind = "test-bounded";
        assert.deepEqual(
          await env.oneTime.putBounded({ kind, digest: "b1", now, scope: "s1", maxLive: 1, maxTotal: 5, record: { expiresAt: iso(now + 60_000) } }),
          { created: true }
        );
        const second = await env.oneTime.putBounded({ kind, digest: "b2", now, scope: "s1", maxLive: 1, maxTotal: 5, record: { expiresAt: iso(now + 60_000) } });
        assert.equal(second.created, false);
        assert.equal(second.reason, "scope-capacity");
        const otherScope = await env.oneTime.putBounded({ kind, digest: "b3", now, scope: "s2", maxLive: 1, maxTotal: 1, record: { expiresAt: iso(now + 60_000) } });
        assert.equal(otherScope.created, false);
        assert.equal(otherScope.reason, "total-capacity");
        const duplicate = await env.oneTime.putBounded({ kind, digest: "b1", now, scope: "s1", maxLive: 1, maxTotal: 5, record: { expiresAt: iso(now + 60_000) } });
        assert.equal(duplicate.created, false);
        assert.equal(duplicate.reason, "exists");
      });

      it("inserts every batch entry together or nothing", async () => {
        const now = Date.now();
        const kind = "test-batch";
        const ok = await env.oneTime.putBatch({
          entries: [
            { kind, digest: "c1-" + crypto.randomBytes(4).toString("hex"), now, maxLive: 10, record: { expiresAt: iso(now + 60_000) } },
            { kind: "test-batch-pointer", digest: "c2-" + crypto.randomBytes(4).toString("hex"), now, record: { expiresAt: iso(now + 60_000) } }
          ]
        });
        assert.deepEqual(ok, { created: true });
        const existing = "c3-" + crypto.randomBytes(4).toString("hex");
        await env.oneTime.put({ kind, digest: existing, now, record: { expiresAt: iso(now + 60_000) } });
        const pointerDigest = "c4-" + crypto.randomBytes(4).toString("hex");
        const failed = await env.oneTime.putBatch({
          entries: [
            { kind, digest: existing, now, record: { expiresAt: iso(now + 60_000) } },
            { kind: "test-batch-pointer", digest: pointerDigest, now, record: { expiresAt: iso(now + 60_000) } }
          ]
        });
        assert.equal(failed.created, false);
        assert.equal(failed.reason, "exists");
        assert.equal(await env.oneTime.get({ kind: "test-batch-pointer", digest: pointerDigest }), null, "no orphan record after a failed batch");
      });

      it("honours update/consume conditions and consumes exactly once", async () => {
        const now = Date.now();
        const kind = "test-conditions";
        const digest = "cond-" + crypto.randomBytes(4).toString("hex");
        await env.oneTime.put({
          kind,
          digest,
          now,
          record: { expiresAt: iso(now + 60_000), status: "pending", clientBinding: "b1", purpose: "browser" }
        });
        assert.equal(
          await env.oneTime.update({ kind, digest, now, conditions: { status: "pending", bindingEquals: "nope" }, patch: { status: "approved" } }),
          null
        );
        assert.equal(
          (await env.oneTime.update({ kind, digest, now, conditions: { status: "pending", bindingEquals: "b1" }, patch: { status: "approved" } })).status,
          "approved"
        );
        assert.equal(
          await env.oneTime.update({ kind, digest, now, conditions: { status: "pending" }, patch: { status: "cancelled" } }),
          null,
          "the record is no longer pending"
        );
        const consumed = await env.oneTime.consume({ kind, digest, now: now + 1, conditions: { status: "approved", notExpired: true, bindingEquals: "b1" } });
        assert.ok(consumed);
        assert.ok(consumed.consumedAt);
        assert.equal(await env.oneTime.consume({ kind, digest, now: now + 2, conditions: { status: "approved" } }), null);
      });

      it("counts attempts inside one window and refuses past the maximum", async () => {
        const now = Date.now();
        const kind = "test-bump";
        const digest = "bump-" + crypto.randomBytes(4).toString("hex");
        const first = await env.oneTime.bump({ kind, digest, now, ttlMs: 60_000, max: 2, maxBuckets: 100, patch: {} });
        assert.deepEqual([first.count, first.allowed], [1, true]);
        const second = await env.oneTime.bump({ kind, digest, now: now + 1, ttlMs: 60_000, max: 2, maxBuckets: 100, patch: {} });
        assert.deepEqual([second.count, second.allowed], [2, true]);
        const third = await env.oneTime.bump({ kind, digest, now: now + 2, ttlMs: 60_000, max: 2, maxBuckets: 100, patch: {} });
        assert.deepEqual([third.count, third.allowed], [2, false]);
      });

      it("counts and prunes live and consumed records", async () => {
        const now = Date.now();
        const kind = "test-count";
        const liveDigest = "live-" + crypto.randomBytes(4).toString("hex");
        const goneDigest = "gone-" + crypto.randomBytes(4).toString("hex");
        await env.oneTime.put({ kind, digest: liveDigest, now, record: { expiresAt: iso(now + 60_000) } });
        await env.oneTime.put({ kind, digest: goneDigest, now, record: { expiresAt: iso(now + 60_000) } });
        await env.oneTime.consume({ kind, digest: goneDigest, now, conditions: {} });
        assert.equal(await env.oneTime.count({ kind, now }), 1);
        assert.ok((await env.oneTime.prune({ kind, now, limit: 100 })) >= 1);
        assert.equal(await env.oneTime.get({ kind, digest: goneDigest }), null);
        assert.ok(await env.oneTime.get({ kind, digest: liveDigest }));
      });
    });

    describe("real login-flow integration over the store", () => {
      let sessions;
      let key;
      before(() => {
        key = crypto.randomBytes(32);
        sessions = createSessionManager({
          repository: env.sessions,
          accounts: { get: (id) => env.accountsGet(id) },
          clock: { now: () => Date.now() },
          unitOfWork: env.unitOfWork,
          key,
          config: { idleTtlMs: 60_000, absoluteTtlMs: DAY_MS }
        });
      });

      it("issues, authenticates, renews and revokes a session through the manager", async () => {
        const issued = await sessions.issue({ accountId: "u1" });
        const actor = await sessions.authenticate({ token: issued.token });
        assert.ok(actor);
        assert.deepEqual(actor.roles, ["reviewer"]);
        assert.equal((await sessions.renew({ token: issued.token })).sessionId, issued.sessionId);
        assert.equal(await sessions.verifyCsrf({ sessionId: issued.sessionId, token: issued.csrfToken }), true);
        assert.equal(await sessions.verifyCsrf({ sessionId: issued.sessionId, token: "wrong" }), false);
        assert.equal(await sessions.revoke({ token: issued.token }), true);
      });

      it("rejects a replayed OAuth state and a replayed authorization code", async () => {
        const flow = createOAuthStateFlow({
          store: env.oneTime,
          clock: { now: () => Date.now() },
          key,
          sealer: createAesGcmSealer(key),
          config: { stateTtlMs: 60_000, codeTtlMs: 60_000, redirectUri: "https://studio.example/auth/callback" }
        });
        const begin = await flow.begin({ providerId: "ldap-corp", tenant: "corp", clientBinding: "browser-1", purpose: "browser" });
        const consumed = await flow.consume({ state: begin.state, providerId: "ldap-corp", tenant: "corp", clientBinding: "browser-1" });
        assert.equal(consumed.providerId, "ldap-corp");
        await assert.rejects(() => flow.consume({ state: begin.state, providerId: "ldap-corp", tenant: "corp", clientBinding: "browser-1" }));
        await flow.claimCode({ providerId: "ldap-corp", tenant: "corp", code: "code-1" });
        await assert.rejects(() => flow.claimCode({ providerId: "ldap-corp", tenant: "corp", code: "code-1" }), /already exchanged/);
      });

      it("approves and claims a CLI confirmation exactly once", async () => {
        const reader = {
          resolve: async (token) => {
            try {
              const actor = await sessions.authenticate({ token });
              return actor ? { sessionId: actor.sessionId, accountId: actor.accountId } : null;
            } catch {
              return null;
            }
          },
          getActive: async (sessionId) => {
            const record = await sessions.inspect({ sessionId });
            return record && !record.revokedAt && !record.consumedAt ? { accountId: record.accountId } : null;
          }
        };
        const flow = createCliConfirmationFlow({
          store: env.oneTime,
          clock: { now: () => Date.now() },
          key,
          sessions: reader,
          accounts: { get: (id) => env.accountsGet(id) },
          config: { requestTtlMs: 60_000, pollIntervalMs: 1 }
        });
        const start = await flow.start({ clientBinding: "cli-1" });
        assert.ok(start.userCode.length >= 8);
        const approver = await sessions.issue({ accountId: "u1" });
        const approved = await flow.approve({ userCode: start.userCode, sessionToken: approver.token });
        assert.equal(approved.accountId, "u1");
        const claimed = await flow.claim({ requestSecret: start.requestSecret, clientBinding: "cli-1" });
        assert.equal(claimed.accountId, "u1");
        await assert.rejects(() => flow.claim({ requestSecret: start.requestSecret, clientBinding: "cli-1" }));
      });
    });
  });
}

module.exports = { runSessionStoreContract };
