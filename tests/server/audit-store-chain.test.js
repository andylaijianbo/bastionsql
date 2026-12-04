"use strict";

// Tamper-evident audit chain over the stored rows (review-07 §2, ADR-0033):
// link construction, verification, and the ways a chain can be broken.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");

const { createMemoryStore, createSqliteStore } = require("../../src/server/store");

function secretKey() {
  return crypto.randomBytes(32).toString("hex");
}

async function seed(store, count) {
  for (let index = 0; index < count; index += 1) {
    await store.auditEvents.create({
      actor: { id: "u" + index, roles: ["reviewer"], team: "t" },
      action: "test.event." + index,
      targetType: "test",
      targetId: "x" + index,
      summary: "event " + index,
      details: { n: index }
    });
  }
}

async function exerciseBackend(label, make) {
  const { store, cleanup } = await make();
  try {
    await seed(store, 3);
    const rows = await store.auditEvents.chain({ limit: 100 });
    assert.equal(rows.length, 3, label + ": three chained rows");
    assert.deepEqual(rows.map((r) => r.sequence), [1, 2, 3], label + ": sequences are contiguous from 1");
    assert.equal(rows[0].prevHash, store.auditChain.genesisHash, label + ": the first row links to genesis");
    assert.equal(rows[1].prevHash, rows[0].hmac, label + ": each row links to the previous hmac");
    assert.equal(store.auditChain.verify(rows).valid, true, label + ": a clean chain verifies");
    // A modified body breaks the row's own hmac.
    const tampered = rows.map((row) => ({ ...row }));
    tampered[1].summary = "rewritten";
    const tamperedResult = store.auditChain.verify(tampered);
    assert.equal(tamperedResult.valid, false);
    assert.equal(tamperedResult.reason, "hmac");
    assert.equal(tamperedResult.checked, 1, label + ": verification stops at the modified row");
    // A deleted middle row leaves a hole.
    assert.equal(store.auditChain.verify([rows[0], rows[2]]).reason, "hole");
    // A reordered/duplicated row is refused.
    assert.equal(store.auditChain.verify([rows[0], rows[0], rows[1]]).reason, "reordered");
    // A rewritten prevHash breaks the link.
    const relinked = rows.map((row) => ({ ...row }));
    relinked[2].prevHash = store.auditChain.genesisHash;
    assert.equal(store.auditChain.verify(relinked).reason, "prev-hash");
    // A signed checkpoint covers a verified prefix and its own hmac is checked.
    const checkpoint = store.auditChain.checkpoint(rows);
    assert.equal(store.auditChain.verifyCheckpoint(checkpoint).valid, true);
    assert.equal(checkpoint.sequence, 3);
    assert.equal(store.auditChain.verify(rows.slice(0, 2)).valid, true, label + ": the remaining prefix still verifies");
    assert.equal(
      store.auditChain.verifyCheckpoint({ ...checkpoint, sequence: 4 }).valid,
      false,
      label + ": a rewritten checkpoint fails its hmac"
    );
  } finally {
    await cleanup();
  }
}

test("memory store audit chain", async () => {
  await exerciseBackend("memory", async () => {
    const store = createMemoryStore({ secretKey: secretKey() });
    return { store, cleanup: async () => {} };
  });
});

test("sqlite store audit chain persists across a reopen", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-audit-chain-"));
  const file = path.join(dir, "chain.sqlite");
  const key = secretKey();
  await exerciseBackend("sqlite", async () => {
    const store = createSqliteStore(file, { secretKey: key });
    return { store, cleanup: async () => store.close() };
  });
  // Reopen: the stored rows must still verify with the same instance key.
  const store = createSqliteStore(file, { secretKey: key });
  const rows = await store.auditEvents.chain({ limit: 100 });
  assert.equal(rows.length, 3);
  assert.equal(store.auditChain.verify(rows).valid, true, "a reopened chain still verifies");
  // A different instance key must NOT verify the stored chain.
  const other = createSqliteStore(path.join(dir, "other.sqlite"), { secretKey: secretKey() });
  assert.equal(other.auditChain.verify(rows).valid, false, "a different instance key cannot verify the chain");
  await store.close();
  await other.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
