"use strict";

// Shared behavioural contract for every Store implementation
// (memory / sqlite / postgres).
//
// One behaviour, no per-backend expectations and no skips (review-15 C01):
// every case below runs against every backend and asserts the same result.
// A backend that does not meet a case fails the suite; that failure is the
// evidence handed to the owner of that backend. Divergences must be fixed in
// the store, never declared away here.
//
// Documented order/limit semantics this suite enforces:
//   - list methods return a deterministic order with an explicit tie-breaker;
//   - `auditEvents.list({ limit })` accepts only a positive integer and throws
//     SQLAPI_VALIDATION_FAILED otherwise; omitted limit defaults to 100;
//   - duplicate create of an existing identity is refused and never overwrites;
//     `apis.upsert` is the documented merge exception;
//   - returned values and stored inputs are deep copies (a write snapshots the
//     caller's object at call time, even while the write is still queued).

const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { CODES, KernelError } = require("../../src/kernel/errors");

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date().toISOString();
const OLD = new Date(Date.now() - 400 * DAY_MS).toISOString();
const PENDING = Symbol("pending");

function byFields(fields) {
  return (a, b) => {
    for (const [key, direction] of fields) {
      const av = a[key];
      const bv = b[key];
      if (av === bv) continue;
      const cmp = av === null || av === undefined ? -1 : bv === null || bv === undefined ? 1 : av < bv ? -1 : 1;
      return direction === "asc" ? cmp : -cmp;
    }
    return 0;
  };
}

function assertOrdered(rows, comparator, message) {
  for (let index = 1; index < rows.length; index++) {
    const previous = rows[index - 1];
    const current = rows[index];
    assert.ok(
      comparator(previous, current) <= 0,
      `${message}: ${JSON.stringify(previous)} must not sort after ${JSON.stringify(current)}`
    );
  }
}

// Resolves to the settled value, or PENDING when the promise is still unsettled
// after the grace period. Never leaves a referenced timer behind.
async function observePending(promise, graceMs) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(PENDING), graceMs);
  });
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ settled: true, value }),
        (error) => ({ settled: true, error })
      ),
      timeout.then(() => PENDING)
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isValidationError(error) {
  return error instanceof KernelError && error.code === CODES.SQLAPI_VALIDATION_FAILED;
}

function runStoreContract(options) {
  const label = options.label;
  const expectedKind = options.expectedKind || label;

  describe(`store contract [${label}]`, () => {
    let harness = null;
    let store = null;

    before(async () => {
      harness = await options.createStore();
      store = harness.store;
      if (store && store.ready && typeof store.ready.then === "function") {
        await store.ready;
      }
    });

    after(async () => {
      if (harness && typeof harness.dispose === "function") {
        await harness.dispose();
      }
    });

    test("exposes the shared store surface", () => {
      assert.equal(store.kind, expectedKind);
      assert.equal(typeof store.transaction, "function");
      for (const namespace of [
        "apis",
        "candidates",
        "approvals",
        "releases",
        "activations",
        "consumers",
        "credentials",
        "bindings",
        "invocations",
        "datasources",
        "accounts",
        "authorTokens",
        "auditEvents"
      ]) {
        assert.equal(typeof store[namespace], "object", `namespace ${namespace} must exist`);
      }
    });

    test("apis merge on upsert and are listed in id order", async () => {
      await store.apis.upsert({ id: "c-api", name: "Contract API", ownerTeam: "team-a", custom: { a: 1 } });
      await store.apis.upsert({ id: "c-api", activeReleaseNo: 3 });
      const got = await store.apis.get("c-api");
      assert.equal(got.name, "Contract API");
      assert.equal(got.ownerTeam, "team-a");
      assert.equal(got.activeReleaseNo, 3);
      assert.deepEqual(got.custom, { a: 1 });
      assert.equal(await store.apis.get("c-api-missing"), null);

      await store.apis.upsert({ id: "z-api", name: "Z" });
      await store.apis.upsert({ id: "a-api", name: "A" });
      assertOrdered(await store.apis.list(), byFields([["id", "asc"]]), "apis.list must be ordered by id");
    });

    test("returned objects are deep copies; mutating them does not change storage", async () => {
      await store.apis.upsert({ id: "copy-api", name: "Copy", nested: { n: 1 } });
      const first = await store.apis.get("copy-api");
      first.name = "mutated";
      first.nested.n = 99;
      const second = await store.apis.get("copy-api");
      assert.equal(second.name, "Copy");
      assert.equal(second.nested.n, 1);
    });

    test("stored inputs are snapshotted at call time, even while the write is queued", async () => {
      const api = { id: "input-copy-api", name: "Input Copy", custom: { list: ["a"] } };
      const apiWrite = store.apis.upsert(api);
      api.custom.list.push("b");
      await apiWrite;
      assert.deepEqual((await store.apis.get("input-copy-api")).custom.list, ["a"]);

      const roles = ["developer-owner"];
      const accountWrite = store.accounts.create({ id: "input-copy-account", name: "A", roles });
      roles.push("platform-admin");
      await accountWrite;
      assert.deepEqual((await store.accounts.get("input-copy-account")).roles, ["developer-owner"]);

      const definition = { sql: "SELECT 1", nested: { list: ["x"] } };
      const candidateWrite = store.candidates.create({
        id: "input-copy-candidate",
        apiId: "input-copy-api",
        state: "Ready",
        definitionHash: "copy-hash",
        definition
      });
      definition.sql = "MUTATED";
      definition.nested.list.push("y");
      await candidateWrite;
      const stored = await store.candidates.get("input-copy-candidate");
      assert.equal(stored.definition.sql, "SELECT 1");
      assert.deepEqual(stored.definition.nested.list, ["x"]);

      const allowedFields = ["a"];
      await store.consumers.create({ id: "input-copy-consumer", name: "Input Copy Consumer" });
      const bindingWrite = store.bindings.create({
        id: "input-copy-binding",
        consumerId: "input-copy-consumer",
        apiId: "input-copy-api",
        environment: "prod",
        allowedFields
      });
      allowedFields.push("b");
      await bindingWrite;
      assert.deepEqual((await store.bindings.get("input-copy-binding")).allowedFields, ["a"]);

      const details = { fields: ["a"] };
      const auditWrite = store.auditEvents.create({
        id: "input-copy-audit",
        action: "copy.event",
        targetId: "copy-target",
        details
      });
      details.fields.push("b");
      await auditWrite;
      assert.deepEqual((await store.auditEvents.list({ action: "copy.event" }))[0].details.fields, ["a"]);
    });

    test("candidates lifecycle, filters and deterministic order", async () => {
      await store.apis.upsert({ id: "cand-api", name: "Candidate API" });
      await store.candidates.create({
        id: "cand-late",
        apiId: "cand-api",
        definitionHash: "hash-late",
        state: "Ready",
        baseReleaseNo: 0,
        proposedBy: "author-1",
        createdAt: "2026-01-03T00:00:00.000Z",
        definition: { sql: "SELECT 3" }
      });
      await store.candidates.create({
        id: "cand-early",
        apiId: "cand-api",
        definitionHash: "hash-early",
        state: "AwaitingApproval",
        baseReleaseNo: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        definition: { sql: "SELECT 1" }
      });

      assert.equal((await store.candidates.get("cand-early")).definitionHash, "hash-early");
      assert.equal((await store.candidates.findOpenByHash("cand-api", "hash-early")).id, "cand-early");
      assert.equal((await store.candidates.list()).length >= 2, true, "empty filter lists every candidate");
      assertOrdered(
        await store.candidates.list({ apiId: "cand-api" }),
        byFields([["createdAt", "asc"], ["id", "asc"]]),
        "candidates.list must be ordered by createdAt then id"
      );
      assert.deepEqual(
        (await store.candidates.list({ apiId: "cand-api" })).map((candidate) => candidate.id),
        ["cand-early", "cand-late"]
      );
      assert.equal((await store.candidates.list({ apiId: "cand-api", state: "Nope" })).length, 0);
      assert.equal(await store.candidates.get("cand-missing"), null);
      assert.equal(await store.candidates.update("cand-missing", { state: "x" }), null);

      await store.candidates.update("cand-early", { state: "Ready" });
      const approval = await store.approvals.create({
        id: "appr-1",
        candidateId: "cand-early",
        definitionHash: "hash-early",
        reviewer: "reviewer-1",
        role: "reviewer",
        decision: "approve",
        comment: "ok",
        at: NOW
      });
      assert.equal(approval.id, "appr-1");
      const forCandidate = await store.approvals.listForCandidate("cand-early");
      assert.equal(forCandidate.length, 1);
      assert.equal(forCandidate[0].decision, "approve");
      assert.deepEqual(await store.approvals.listForCandidate("cand-missing"), []);
    });

    test("identity fields cannot be silently rewritten by update", async () => {
      await store.candidates.update("cand-early", { id: "cand-hijacked", state: "Ready" });
      assert.equal(await store.candidates.get("cand-hijacked"), null, "update must not move the row");
      assert.equal((await store.candidates.get("cand-early")).id, "cand-early");

      await store.accounts.update("input-copy-account", { id: "account-hijacked" });
      assert.equal(await store.accounts.get("account-hijacked"), null, "update must not move the row");
      assert.equal((await store.accounts.get("input-copy-account")).id, "input-copy-account");
    });

    test("duplicate identity creates are refused for every safe object", async () => {
      await store.apis.upsert({ id: "dup-api", name: "Dup API" });

      await store.consumers.create({ id: "dup-consumer", name: "First Consumer" });
      await assert.rejects(() => store.consumers.create({ id: "dup-consumer", name: "Second Consumer" }));
      assert.equal((await store.consumers.get("dup-consumer")).name, "First Consumer");

      await store.candidates.create({
        id: "dup-candidate",
        apiId: "dup-api",
        state: "Ready",
        definitionHash: "dup-hash"
      });
      await assert.rejects(() =>
        store.candidates.create({ id: "dup-candidate", apiId: "dup-api", state: "Blocked", definitionHash: "other" })
      );
      assert.equal((await store.candidates.get("dup-candidate")).state, "Ready");

      await store.accounts.create({ id: "dup-account", name: "First Account", roles: ["reviewer"] });
      await assert.rejects(() => store.accounts.create({ id: "dup-account", name: "Second Account", roles: ["reviewer"] }));
      assert.equal((await store.accounts.get("dup-account")).name, "First Account");

      await store.credentials.create({ id: "dup-credential", consumerId: "dup-consumer", tokenHash: "dup-cred" });
      await assert.rejects(() =>
        store.credentials.create({ id: "dup-credential", consumerId: "dup-consumer", tokenHash: "dup-cred-2" })
      );
      assert.equal((await store.credentials.listForConsumer("dup-consumer")).length, 1);

      await store.authorTokens.create({ id: "dup-token", tokenHash: "dup-token-hash", accountId: "dup-account" });
      await assert.rejects(() =>
        store.authorTokens.create({ id: "dup-token-2", tokenHash: "dup-token-hash", accountId: "dup-account" })
      );
      assert.equal((await store.authorTokens.list({ accountId: "dup-account" })).length, 1);

      await store.bindings.create({ id: "dup-binding", consumerId: "dup-consumer", apiId: "dup-api", environment: "prod" });
      await assert.rejects(() =>
        store.bindings.create({ id: "dup-binding", consumerId: "dup-consumer", apiId: "dup-api", environment: "dev" })
      );
      assert.equal((await store.bindings.get("dup-binding")).environment, "prod");

      // A full, legal approval record: the duplicate must fail on the identity,
      // not on an unrelated missing column.
      await store.approvals.create({
        id: "dup-approval",
        candidateId: "dup-candidate",
        definitionHash: "dup-hash",
        reviewer: "reviewer-1",
        role: "reviewer",
        decision: "approve",
        comment: "first",
        at: NOW
      });
      await assert.rejects(() =>
        store.approvals.create({
          id: "dup-approval",
          candidateId: "dup-candidate",
          definitionHash: "dup-hash",
          reviewer: "reviewer-2",
          role: "reviewer",
          decision: "request-changes",
          comment: "second",
          at: NOW
        })
      );
      const approvals = await store.approvals.listForCandidate("dup-candidate");
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0].decision, "approve");
    });

    test("releases are append-only, ordered and never overwritten", async () => {
      const apiId = "rel-api";
      await store.apis.upsert({ id: apiId, name: "Release API" });
      assert.equal(await store.releases.getActive(apiId), null);
      assert.equal(await store.releases.get(apiId, 5), null);
      assert.deepEqual(await store.releases.list(apiId), []);

      await store.releases.create({
        apiId,
        releaseNo: 1,
        candidateId: null,
        definitionHash: "h1",
        activatedBy: "tester",
        definition: { api: { name: "Release API" } }
      });
      await store.releases.create({ apiId, releaseNo: 2, candidateId: null, definitionHash: "h2" });
      await store.apis.upsert({ id: apiId, activeReleaseNo: 2 });

      const active = await store.releases.getActive(apiId);
      assert.equal(active.releaseNo, 2);
      assert.deepEqual(
        (await store.releases.list(apiId)).map((release) => release.releaseNo),
        [1, 2],
        "release history is ordered oldest to newest"
      );

      await assert.rejects(() =>
        store.releases.create({ apiId, releaseNo: 2, candidateId: null, definitionHash: "overwrite" })
      );
      assert.equal((await store.releases.get(apiId, 2)).definitionHash, "h2");
      assert.equal((await store.releases.list(apiId)).length, 2);

      await store.activations.create({
        apiId,
        fromReleaseNo: 1,
        toReleaseNo: 2,
        kind: "publish",
        actor: "tester",
        at: NOW
      });
      const activations = await store.activations.list(apiId);
      assert.equal(activations.length, 1);
      assert.equal(activations[0].toReleaseNo, 2);
      assert.equal(activations[0].kind, "publish");
    });

    test("consumers, credentials and bindings", async () => {
      await store.apis.upsert({ id: "c-api", name: "Contract API" });
      const consumer = await store.consumers.create({
        id: "cns-1",
        name: "Contract Consumer",
        kind: "system",
        team: "team-a",
        responsiblePerson: "owner"
      });
      assert.equal(consumer.id, "cns-1");
      assert.equal((await store.consumers.get("cns-1")).name, "Contract Consumer");
      await store.consumers.update("cns-1", { name: "Renamed Consumer" });
      assert.equal((await store.consumers.get("cns-1")).name, "Renamed Consumer");
      assert.equal(await store.consumers.get("cns-missing"), null);
      assert.ok((await store.consumers.list()).length >= 1, "empty filter lists every consumer");

      const credential = await store.credentials.create({
        consumerId: "cns-1",
        name: "Contract Key",
        tokenHash: "cred-hash-1",
        tokenPrefix: "dapi_abc",
        expiresAt: null
      });
      assert.equal((await store.credentials.getByHash("cred-hash-1")).id, credential.id);
      assert.equal(await store.credentials.getByHash("cred-hash-missing"), null);
      assert.equal((await store.credentials.listForConsumer("cns-1")).length, 1);

      await store.credentials.revoke(credential.id);
      assert.equal(
        await store.credentials.getByHash("cred-hash-1"),
        null,
        "revoked credentials are not returned by hash"
      );
      const revoked = (await store.credentials.listForConsumer("cns-1"))[0];
      assert.ok(revoked.revokedAt, "revocation timestamp is stored");

      const binding = await store.bindings.create({
        consumerId: "cns-1",
        apiId: "c-api",
        environment: "prod",
        allowedFields: ["a", "b"],
        rateLimitPerMin: 5,
        approvedBy: "admin"
      });
      const storedBinding = await store.bindings.get(binding.id);
      assert.deepEqual(storedBinding.allowedFields, ["a", "b"]);
      assert.equal(storedBinding.rateLimitPerMin, 5);
      assert.equal((await store.bindings.list()).length >= 1, true, "empty filter lists every binding");
      assert.equal((await store.bindings.list({ consumerId: "cns-1" })).length, 1);
      assert.equal((await store.bindings.list({ consumerId: "nobody" })).length, 0);
      assert.equal((await store.bindings.list({ apiId: "c-api" })).length, 1);
      assert.equal((await store.bindings.list({ environment: "dev" })).length, 0);
      assert.equal(await store.bindings.delete(binding.id), true);
      assert.equal(await store.bindings.get(binding.id), null);
    });

    test("invocations filter, order by at then id, and support controlled retention", async () => {
      await store.invocations.create({ id: "inv-tie-b", apiId: "inv-api", consumerId: "cns-1", outcome: "OK", at: NOW });
      await store.invocations.create({ id: "inv-tie-a", apiId: "inv-api", consumerId: "cns-1", outcome: "ERROR", at: NOW });
      await store.invocations.create({ id: "inv-old", apiId: "inv-api", consumerId: "cns-1", outcome: "OK", at: OLD });

      const all = await store.invocations.list({ apiId: "inv-api" });
      assert.equal(all.length, 3);
      assertOrdered(
        all,
        byFields([["at", "desc"], ["id", "desc"]]),
        "invocations.list must be ordered by at desc then id desc"
      );
      assert.deepEqual(all.slice(0, 2).map((row) => row.id), ["inv-tie-b", "inv-tie-a"]);
      assert.ok((await store.invocations.list()).length >= 3, "empty filter lists every invocation");
      assert.equal((await store.invocations.list({ consumerId: "cns-1" })).length, 3);
      assert.equal((await store.invocations.list({ outcome: "ERROR" })).length, 1);
      assert.equal((await store.invocations.list({ outcome: "Nope" })).length, 0);

      assert.equal(await store.invocations.purgeOlderThan(30), 1);
      assert.deepEqual(
        (await store.invocations.list({ apiId: "inv-api" })).map((row) => row.id),
        ["inv-tie-b", "inv-tie-a"]
      );
    });

    test("audit events filter, order by at then id, and enforce a strict limit", async () => {
      await store.auditEvents.create({
        id: "aud-tie-b",
        action: "contract.event",
        targetType: "contract",
        targetId: "target-1",
        summary: "b",
        at: NOW
      });
      await store.auditEvents.create({
        id: "aud-tie-a",
        actor: { id: "actor-1", roles: ["platform-admin"], team: "platform" },
        action: "contract.event",
        targetType: "contract",
        targetId: "target-1",
        summary: "a",
        at: NOW
      });
      await store.auditEvents.create({
        id: "aud-old",
        action: "contract.event",
        targetType: "contract",
        targetId: "target-1",
        summary: "old",
        at: OLD
      });

      const filtered = await store.auditEvents.list({ action: "contract.event", targetId: "target-1" });
      assert.equal(filtered.length, 3);
      assertOrdered(
        filtered,
        byFields([["at", "desc"], ["id", "desc"]]),
        "auditEvents.list must be ordered by at desc then id desc"
      );
      assert.deepEqual(filtered.slice(0, 2).map((row) => row.id), ["aud-tie-b", "aud-tie-a"]);
      assert.equal((await store.auditEvents.list({ actorId: "actor-1" })).length, 1);
      assert.equal((await store.auditEvents.list({ action: "contract.none" })).length, 0);
      assert.equal((await store.auditEvents.list({ action: "contract.event", limit: 1 })).length, 1);
      assert.equal((await store.auditEvents.list()).length >= 3, true, "omitted limit defaults to 100");

      for (const badLimit of [0, -1, 1.5, "10"]) {
        await assert.rejects(
          () => store.auditEvents.list({ action: "contract.event", limit: badLimit }),
          (error) => isValidationError(error),
          `limit ${JSON.stringify(badLimit)} must be rejected`
        );
      }

      assert.equal(await store.auditEvents.purgeOlderThan(30), 1);
      assert.equal((await store.auditEvents.list({ action: "contract.event" })).length, 2);
    });

    test("datasource secrets round-trip but never appear in list output", async () => {
      const plaintext = "contract-top-secret-pw";
      const created = await store.datasources.create({
        id: "ds-1",
        name: "Contract DS",
        dialect: "postgresql",
        status: "connected",
        connection: { host: "127.0.0.1", port: 5432, user: "u", password: plaintext }
      });
      assert.equal(created.id, "ds-1");

      const stored = await store.datasources.get("ds-1");
      assert.equal(stored.connection.password, plaintext);
      assert.equal(stored.connection.host, "127.0.0.1");

      const listed = await store.datasources.list();
      const row = listed.find((entry) => entry.id === "ds-1");
      assert.ok(row, "datasource must be listed");
      assert.ok(!Object.prototype.hasOwnProperty.call(row, "connection"), "list must not carry connection details");
      assert.ok(!JSON.stringify(listed).includes(plaintext), "list must not leak the secret");

      await store.datasources.update("ds-1", {
        status: "disabled",
        connection: { host: "db.internal", password: "rotated-pw" }
      });
      const updated = await store.datasources.get("ds-1");
      assert.equal(updated.status, "disabled");
      assert.equal(updated.connection.host, "db.internal");
      assert.equal(updated.connection.password, "rotated-pw");
      assert.equal(await store.datasources.get("ds-missing"), null);
      assert.equal(await store.datasources.delete("ds-1"), true);
      assert.equal(await store.datasources.get("ds-1"), null);
    });

    test("accounts and author tokens keep deterministic order", async () => {
      assert.equal((await store.accounts.get("acc-missing")), null);
      await store.authorTokens.create({
        id: "tok-a",
        tokenHash: "token-hash-a",
        accountId: "input-copy-account",
        roles: ["reviewer"],
        scope: "author",
        name: "A",
        createdAt: "2026-01-01T00:00:00.000Z",
        expiresAt: null
      });
      await store.authorTokens.create({
        id: "tok-b",
        tokenHash: "token-hash-b",
        accountId: "input-copy-account",
        roles: ["reviewer"],
        scope: "author",
        name: "B",
        createdAt: "2026-01-02T00:00:00.000Z",
        expiresAt: null
      });
      assert.equal((await store.authorTokens.getByHash("token-hash-a")).accountId, "input-copy-account");
      assert.equal((await store.authorTokens.getById("tok-b")).tokenHash, "token-hash-b");
      assert.equal(await store.authorTokens.getByHash("token-hash-missing"), null);
      assertOrdered(
        await store.authorTokens.list({ accountId: "input-copy-account" }),
        byFields([["createdAt", "desc"], ["id", "desc"]]),
        "authorTokens.list must be ordered by createdAt desc then id desc"
      );
      assert.deepEqual(
        (await store.authorTokens.list({ accountId: "input-copy-account" })).map((token) => token.id),
        ["tok-b", "tok-a"]
      );

      await store.authorTokens.update("token-hash-a", { lastUsedAt: NOW });
      assert.equal((await store.authorTokens.getByHash("token-hash-a")).lastUsedAt, NOW);
      assert.equal(await store.authorTokens.revoke("tok-a"), true);
      assert.ok((await store.authorTokens.getByHash("token-hash-a")).revokedAt, "revocation is recorded");
      assert.equal(await store.authorTokens.revoke("tok-missing"), false);
    });

    test("transactions roll back, nest and preserve application errors", async () => {
      await assert.rejects(() => store.transaction("not-a-function"), TypeError);

      const boom = new Error("contract boom");
      await assert.rejects(
        () =>
          store.transaction(async () => {
            await store.consumers.create({ id: "tx-rollback", name: "Rollback" });
            throw boom;
          }),
        (error) => error === boom,
        "an application error thrown inside a transaction must be preserved"
      );
      assert.equal(await store.consumers.get("tx-rollback"), null, "rolled back write must not persist");

      await store.transaction(async () => {
        await store.transaction(async () => {
          await store.consumers.create({ id: "tx-nested", name: "Nested" });
        });
        await store.consumers.create({ id: "tx-outer", name: "Outer" });
      });
      assert.ok(await store.consumers.get("tx-nested"));
      assert.ok(await store.consumers.get("tx-outer"));
    });

    test("a concurrent write is not lost by a committing transaction", async () => {
      let signalStarted;
      const started = new Promise((resolve) => {
        signalStarted = resolve;
      });
      let releaseGate;
      const gate = new Promise((resolve) => {
        releaseGate = resolve;
      });

      const transaction = store.transaction(async () => {
        await store.consumers.create({ id: "tx-concurrent", name: "Concurrent" });
        signalStarted();
        await gate;
      });

      try {
        await started;
        const concurrent = store.invocations.create({ id: "inv-concurrent", apiId: "concurrent-api", at: NOW });
        releaseGate();
        await transaction;
        await concurrent;
      } finally {
        releaseGate();
        await transaction.catch(() => {});
      }

      assert.ok(await store.consumers.get("tx-concurrent"));
      assert.equal((await store.invocations.list({ apiId: "concurrent-api" })).length, 1);
    });

    test("an uncommitted write is never visible as committed data", async () => {
      let signalStarted;
      const started = new Promise((resolve) => {
        signalStarted = resolve;
      });
      let releaseGate;
      const gate = new Promise((resolve) => {
        releaseGate = resolve;
      });

      let transaction = null;
      try {
        transaction = store.transaction(async () => {
          await store.consumers.create({ id: "tx-isolated", name: "Isolated" });
          signalStarted();
          await gate;
        });
        await started;

        // A store may legitimately block this read (single-connection SQLite) or
        // resolve it against the pre-commit state (memory/PostgreSQL). Either
        // way it must never return the uncommitted record.
        const observed = await observePending(store.consumers.get("tx-isolated"), 150);
        if (observed !== PENDING) {
          assert.equal(observed.settled, true);
          assert.equal(observed.error, undefined);
          assert.equal(observed.value, null, "uncommitted data must not be visible");
        }
      } finally {
        releaseGate();
        if (transaction) await transaction.catch(() => {});
      }

      assert.ok(await store.consumers.get("tx-isolated"), "committed data must be visible after commit");
    });
  });
}

module.exports = { runStoreContract };
