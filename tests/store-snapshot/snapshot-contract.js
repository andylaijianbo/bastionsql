"use strict";

// Shared snapshot contract for memory / SQLite / PostgreSQL (review-75).
// Every backend must produce and accept the same logical format, keep complete
// history (including >100 audit/invocation rows), preserve datasource
// ciphertext, and import atomically into an empty target only.

const assert = require("node:assert/strict");
const { describe, test, before, after } = require("node:test");
const { COLLECTIONS, SNAPSHOT_VERSION } = require("../../src/server/store/snapshot");

const HISTORY = 120;
const PASSWORD = "snapshot-plaintext-secret";

async function seed(store) {
  await store.apis.upsert({ id: "snap-api", name: "Snapshot API", ownerTeam: "team-a" });
  await store.apis.upsert({ id: "snap-api-2", name: "Second API" });
  await store.candidates.create({
    id: "snap-cand",
    apiId: "snap-api",
    definitionHash: "h-1",
    state: "Ready",
    baseReleaseNo: 0,
    definition: { sql: "SELECT 1" }
  });
  await store.approvals.create({
    id: "snap-appr",
    candidateId: "snap-cand",
    definitionHash: "h-1",
    reviewer: "r1",
    role: "reviewer",
    decision: "approve",
    at: "2026-01-01T00:00:00.000Z"
  });
  await store.releases.create({
    apiId: "snap-api",
    releaseNo: 1,
    candidateId: "snap-cand",
    definitionHash: "h-1",
    activatedBy: "tester",
    definition: { sql: "SELECT 1" }
  });
  await store.apis.upsert({ id: "snap-api", activeReleaseNo: 1 });
  await store.activations.create({
    id: "snap-act",
    apiId: "snap-api",
    fromReleaseNo: 0,
    toReleaseNo: 1,
    kind: "publish",
    actor: "tester",
    at: "2026-01-01T00:00:01.000Z"
  });
  await store.consumers.create({ id: "snap-cons", name: "Consumer", kind: "system", team: "team-a" });
  await store.credentials.create({
    id: "snap-cred",
    consumerId: "snap-cons",
    name: "Key",
    tokenHash: "hash-1",
    tokenPrefix: "dapi_x",
    expiresAt: null
  });
  await store.bindings.create({ id: "snap-bind", consumerId: "snap-cons", apiId: "snap-api", environment: "prod", allowedFields: ["a"] });
  await store.accounts.create({ id: "snap-acct", name: "Account", roles: ["platform-admin"], team: "platform", status: "active" });
  await store.authorTokens.create({ id: "snap-tok", tokenHash: "tok-hash-1", accountId: "snap-acct", roles: ["platform-admin"], scope: "author" });
  await store.datasources.create({
    id: "snap-ds",
    name: "DS",
    dialect: "postgresql",
    status: "connected",
    connection: { host: "db.internal", port: 5432, password: PASSWORD }
  });
  for (let index = 0; index < HISTORY; index++) {
    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, index % 60, index)).toISOString();
    await store.invocations.create({
      id: `snap-inv-${String(index).padStart(3, "0")}`,
      apiId: "snap-api",
      consumerId: "snap-cons",
      outcome: "OK",
      at
    });
    await store.auditEvents.create({
      id: `snap-aud-${String(index).padStart(3, "0")}`,
      action: "snapshot.event",
      targetId: "snap-api",
      summary: `event ${index}`,
      at
    });
  }
}

function assertComplete(snapshot) {
  assert.equal(snapshot.snapshotVersion, SNAPSHOT_VERSION);
  for (const name of COLLECTIONS) {
    assert.ok(Array.isArray(snapshot.collections[name]), `${name} must be an array`);
    assert.ok(snapshot.collections[name].length > 0, `${name} must contain data`);
  }
  assert.equal(snapshot.collections.invocations.length, HISTORY);
  assert.equal(snapshot.collections.auditEvents.length, HISTORY, "snapshot must not be limited to 100 events");
  assert.match(snapshot.collections.datasources[0].connectionEnc, /^enc:/, "ciphertext must be preserved");
  assert.ok(!JSON.stringify(snapshot).includes(PASSWORD), "no plaintext connection secret may appear");
}

const EMPTY_COLLECTIONS = () => Object.fromEntries(COLLECTIONS.map((name) => [name, []]));

function runSnapshotContract(options) {
  describe(`store snapshot [${options.label}]`, () => {
    let source = null;
    let target = null;

    before(async () => {
      source = await options.createStore();
      await seed(source.store);
      target = await options.createStore();
    });

    after(async () => {
      for (const harness of [source, target]) {
        if (harness && typeof harness.dispose === "function") await harness.dispose();
      }
    });

    test("exports every collection completely and imports into an empty target", async () => {
      const snapshot = await source.store.exportSnapshot();
      assertComplete(snapshot);
      await target.store.importSnapshot(snapshot);
      const restored = await target.store.exportSnapshot();
      assert.deepEqual(restored.collections, snapshot.collections, "a restored snapshot must equal the source");
    });

    test("importing into a non-empty target is refused without touching it", async () => {
      const snapshot = await source.store.exportSnapshot();
      const occupied = await options.createStore();
      try {
        await occupied.store.apis.upsert({ id: "snap-api", name: "Changed" });
        await assert.rejects(() => occupied.store.importSnapshot(snapshot), /not empty/);
        assert.equal((await occupied.store.apis.get("snap-api")).name, "Changed", "existing data must be untouched");
        assert.equal(await occupied.store.consumers.get("snap-cons"), null, "no partial import may remain");
      } finally {
        if (typeof occupied.dispose === "function") await occupied.dispose();
      }
    });

    test("bypass, wrong version, unknown collection, malformed input and budgets are refused", async () => {
      const snapshot = await source.store.exportSnapshot();
      const clone = () => JSON.parse(JSON.stringify(snapshot));
      const empty = await options.createStore();
      try {
        await assert.rejects(() => empty.store.importSnapshot(clone(), { allowNonEmpty: true }), /non-empty target is not supported/);
        const wrongVersion = clone();
        wrongVersion.snapshotVersion = 99;
        await assert.rejects(() => empty.store.importSnapshot(wrongVersion), /unsupported snapshotVersion/);
        const unknown = clone();
        unknown.collections.extra = [];
        await assert.rejects(() => empty.store.importSnapshot(unknown), /unknown snapshot collection/);
        const duplicate = clone();
        duplicate.collections.apis.push({ ...duplicate.collections.apis[0] });
        await assert.rejects(() => empty.store.importSnapshot(duplicate), /duplicate identity/);
        const dangling = clone();
        dangling.collections.candidates[0].apiId = "missing-api";
        await assert.rejects(() => empty.store.importSnapshot(dangling), /not present in the snapshot/);
        const accessor = clone();
        Object.defineProperty(accessor.collections.apis[0], "id", { get: () => "snap-api", enumerable: true });
        await assert.rejects(() => empty.store.importSnapshot(accessor), /accessor property/);
        const cyclic = clone();
        cyclic.collections.apis[0].self = cyclic.collections.apis[0];
        await assert.rejects(() => empty.store.importSnapshot(cyclic), /cycle/);
        await assert.rejects(() => empty.store.importSnapshot(clone(), { maxTotalRecords: 3 }), /record budget|more than/);
        await assert.rejects(() => empty.store.importSnapshot(clone(), { maxBytes: 16 }), /byte budget/);
        await assert.rejects(() => empty.store.importSnapshot(clone(), { batchSize: 0 }), /positive safe integer/);
        // A per-import crypto provider can no longer bypass the target key.
        await assert.rejects(
          () => empty.store.importSnapshot(clone(), { crypto: { encryptSecret: () => "enc:x", decryptSecret: () => { throw new Error("bad key"); } } }),
          /does not accept a crypto override/
        );
        // Nor can a well-formed but wrong-key ciphertext be replaced by a
        // provider that pretends to decrypt it.
        await assert.rejects(
          () =>
            empty.store.importSnapshot(clone(), {
              crypto: { encryptSecret: (value) => value, decryptSecret: (value) => value }
            }),
          /does not accept a crypto override/
        );
        const plaintext = clone();
        plaintext.collections.datasources[0].connectionEnc = "host=db.internal password=oops";
        await assert.rejects(() => empty.store.importSnapshot(plaintext), /does not carry encrypted connection material/);
        const after = await empty.store.exportSnapshot();
        assert.deepEqual(after.collections, EMPTY_COLLECTIONS(), "every refused import must leave the target empty");
      } finally {
        if (typeof empty.dispose === "function") await empty.dispose();
      }
    });

    test("a refused snapshot leaves the target empty", async () => {
      const snapshot = await source.store.exportSnapshot();
      const broken = JSON.parse(JSON.stringify(snapshot));
      broken.collections.credentials.push({ ...broken.collections.credentials[0], id: null, tokenHash: "second-hash" });
      const empty = await options.createStore();
      try {
        await assert.rejects(() => empty.store.importSnapshot(broken), /invalid 'id'|required identity/);
        const after = await empty.store.exportSnapshot();
        assert.equal(after.collections.apis.length, 0, "a refused import must leave the target empty");
      } finally {
        if (typeof empty.dispose === "function") await empty.dispose();
      }
    });

    test("validation refuses absurd budgets and never executes accessors", async () => {
      const snapshot = await source.store.exportSnapshot();
      const clone = () => JSON.parse(JSON.stringify(snapshot));
      const empty = await options.createStore();
      try {
        for (const budget of [{ maxBytes: 1e100 }, { maxTotalRecords: Number.MAX_SAFE_INTEGER + 1 }, { totalTimeoutMs: 99999999999 }]) {
          await assert.rejects(() => empty.store.importSnapshot(clone(), budget), /positive safe integer|hard limit/);
        }

        let calls = 0;
        const withIndexGetter = clone();
        withIndexGetter.collections.apis = [];
        Object.defineProperty(withIndexGetter.collections.apis, "0", {
          get() {
            calls += 1;
            return { id: "snap-api" };
          },
          enumerable: true
        });
        withIndexGetter.collections.apis.length = 1;
        await assert.rejects(() => empty.store.importSnapshot(withIndexGetter), /accessor property/);
        assert.equal(calls, 0, "an accessor must never be executed");

        let wrapperCalls = 0;
        const withWrapperGetter = clone();
        Object.defineProperty(withWrapperGetter, "snapshotVersion", {
          get() {
            wrapperCalls += 1;
            return SNAPSHOT_VERSION;
          },
          enumerable: true
        });
        await assert.rejects(() => empty.store.importSnapshot(withWrapperGetter), /accessor property/);
        assert.equal(wrapperCalls, 0, "a wrapper accessor must never be executed");

        const withCollectionsGetter = clone();
        Object.defineProperty(withCollectionsGetter.collections, "apis", {
          get() {
            wrapperCalls += 1;
            return [];
          },
          enumerable: true
        });
        await assert.rejects(() => empty.store.importSnapshot(withCollectionsGetter), /accessor property/);
        assert.equal(wrapperCalls, 0, "a collections accessor must never be executed");

        const multibyte = clone();
        multibyte.collections.apis = [{ id: "utf8", note: "\u4e2d".repeat(40) }];
        await assert.rejects(() => empty.store.importSnapshot(multibyte, { maxBytes: 200 }), /byte budget/);

        const after = await empty.store.exportSnapshot();
        assert.deepEqual(after.collections, EMPTY_COLLECTIONS(), "every refused import must leave the target empty");
      } finally {
        if (typeof empty.dispose === "function") await empty.dispose();
      }
    });

    test("the input is captured before any await, so late mutations never change the import", async () => {
      const snapshot = await source.store.exportSnapshot();
      const empty = await options.createStore();
      try {
        const authority = JSON.parse(JSON.stringify(snapshot));
        const expected = COLLECTIONS.reduce((total, name) => total + snapshot.collections[name].length, 0);
        const pending = empty.store.importSnapshot(authority, { maxTotalRecords: 1000000 });
        // Mutate the caller's objects immediately after the call, before awaiting.
        authority.collections.apis.push({
          id: "late-mutation",
          name: "not-in-validated-snapshot",
          activeReleaseNo: null,
          updatedAt: null
        });
        authority.snapshotVersion = 99;
        const result = await pending;
        assert.equal(result.imported, expected, "the captured copy decides the import");
        assert.equal(await empty.store.apis.get("late-mutation"), null, "a late mutation must never be imported");
        assert.equal((await empty.store.exportSnapshot()).collections.apis.length, snapshot.collections.apis.length);
      } finally {
        if (typeof empty.dispose === "function") await empty.dispose();
      }
    });

    test("the deadline is monotonic and an expired total budget never commits", async () => {
      const originalNow = Date.now;
      const snapshot = await source.store.exportSnapshot();
      const empty = await options.createStore();
      try {
        const { createSnapshotDeadline } = require("../../src/server/store/snapshot");
        const deadline = createSnapshotDeadline(40, "monotonic test");
        await new Promise((resolve) => setTimeout(resolve, 80));
        Date.now = () => originalNow() - 10 * 60 * 1000; // wall clock jumps backwards
        let expired = false;
        try {
          deadline.assertAlive();
        } catch {
          expired = true;
        }
        assert.equal(expired, true, "a wall-clock rollback must not extend the deadline");
        Date.now = originalNow;

        // A total budget that expires during capture must leave the target empty.
        const big = JSON.parse(JSON.stringify(snapshot));
        big.collections.apis = Array.from({ length: 4000 }, (_, index) => ({
          id: `bulk-${index}`,
          name: `bulk ${index}`,
          activeReleaseNo: null,
          updatedAt: null
        }));
        await assert.rejects(() => empty.store.importSnapshot(big, { totalTimeoutMs: 1 }), /total budget/);
        assert.deepEqual((await empty.store.exportSnapshot()).collections, EMPTY_COLLECTIONS());
      } finally {
        Date.now = originalNow;
        if (typeof empty.dispose === "function") await empty.dispose();
      }
    });
  });
}

module.exports = { EMPTY_COLLECTIONS, HISTORY, PASSWORD, assertComplete, runSnapshotContract, seed };
