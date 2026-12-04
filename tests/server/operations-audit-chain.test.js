"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  OperationsError,
  canonicalJson,
  redactBody,
  buildEvent,
  verifyChain,
  createCheckpoint,
  verifyCheckpoint,
  planRetention,
  createMigrationBoundary,
  eventHash,
  hashBody,
  computeHmac,
  GENESIS_HASH
} = require("../../src/server/operations");

const FIXTURES = path.join(__dirname, "..", "fixtures", "operations");
const HMAC_KEYS = { 1: "hmac-key-version-1" };
const KEY_VERSION = 1;

function codeOf(err) {
  return err instanceof OperationsError ? err.code : null;
}

function at(sequence) {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)).toISOString();
}

function makeEvent(sequence, prevHash, payload, options = {}) {
  const keyVersion = options.keyVersion || KEY_VERSION;
  return buildEvent({
    sequence,
    prevHash,
    kind: options.kind || "candidate.propose",
    payload,
    at: options.at || at(sequence),
    keyVersion,
    hmacKey: options.hmacKey || HMAC_KEYS[keyVersion]
  });
}

function makeChain(count = 3, payloadFor = (index) => ({ candidateId: `c${index}` })) {
  const events = [];
  let prevHash = GENESIS_HASH;
  for (let index = 1; index <= count; index += 1) {
    const event = makeEvent(index, prevHash, payloadFor(index));
    events.push(event);
    prevHash = eventHash(event);
  }
  return events;
}

test("audit: canonical JSON matches fixture cases and is key-order independent", () => {
  const cases = JSON.parse(fs.readFileSync(path.join(FIXTURES, "canonical-cases.json"), "utf8"));
  for (const entry of cases) {
    assert.equal(canonicalJson(entry.value), entry.canonical, JSON.stringify(entry.value));
  }
  assert.equal(
    canonicalJson({ b: 2, a: { d: 4, c: [3, 2, 1] } }),
    canonicalJson({ a: { c: [3, 2, 1], d: 4 }, b: 2 })
  );
});

test("audit: canonical JSON rejects non-JSON and risky values", () => {
  const cyclic = {};
  cyclic.self = cyclic;
  const date = new Date();
  const sparse = [];
  sparse[2] = 1;

  const bad = [
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    10n,
    () => 1,
    Symbol("s"),
    cyclic,
    date,
    Object.create({ inherited: true }),
    sparse,
    { ok: undefined }
  ];
  for (const value of bad) {
    assert.throws(() => canonicalJson(value), (err) => codeOf(err) === "AUDIT_CANONICAL_INVALID");
  }
});

test("audit: redaction drops secrets and upstream error detail before hashing", () => {
  const input = JSON.parse(fs.readFileSync(path.join(FIXTURES, "redaction-input.json"), "utf8"));
  const body = redactBody("candidate.propose", input);
  const serialized = JSON.stringify(body);
  for (const secret of [
    "token-value",
    "hunter2",
    "postgres://user:pw@host/db",
    "SELECT * FROM secrets",
    "authorization-value"
  ]) {
    assert.ok(!serialized.includes(secret), `redacted body leaked ${secret}`);
  }
  assert.ok(!serialized.includes('"sql"'));
  assert.ok(!serialized.includes('"params"'));
  assert.ok(!serialized.includes('"connection"'));
  assert.equal(body.data.candidateId, "c-1");

  const withError = redactBody("job.failed", { error: new Error("boom secret sql"), code: "E_FAIL" });
  assert.ok(!JSON.stringify(withError).includes("boom"));
});

test("audit: built events hash the redacted body, never the raw payload", () => {
  const event = makeEvent(1, GENESIS_HASH, { candidateId: "c-1", token: "leak-me" });
  assert.equal(event.sequence, 1);
  assert.equal(event.keyVersion, 1);
  assert.match(event.bodyHash, /^[0-9a-f]{64}$/);
  assert.match(event.hmac, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(event).includes("leak-me"));
  assert.equal(event.bodyHash, hashBody(event.body));
});

test("audit: a valid chain verifies and reports the no-checkpoint boundary", () => {
  const events = makeChain(3);
  const result = verifyChain(events, { hmacKeys: HMAC_KEYS });
  assert.equal(result.valid, true);
  assert.equal(result.checked, 3);
  assert.deepEqual(result.sequenceRange, { from: 1, to: 3 });
  assert.equal(result.boundary.source, "none");
  assert.equal(result.boundary.externalCheckpointProvided, false);
  assert.equal(result.boundary.tailDeletionVerifiable, false);
  assert.ok(result.boundary.note.length > 0);
});

test("audit: changed body, hmac, order, sequence, or key version is detected", () => {
  const modifiedBody = makeChain(3);
  modifiedBody[1].body.data.candidateId = "tampered";
  assert.equal(verifyChain(modifiedBody, { hmacKeys: HMAC_KEYS }).reason, "body");

  const modifiedHmac = makeChain(3);
  modifiedHmac[2].hmac = modifiedHmac[2].hmac.replace(/^./, (c) => (c === "a" ? "b" : "a"));
  assert.equal(verifyChain(modifiedHmac, { hmacKeys: HMAC_KEYS }).reason, "hmac");

  const middleDelete = makeChain(5);
  middleDelete.splice(2, 1);
  assert.equal(verifyChain(middleDelete, { hmacKeys: HMAC_KEYS }).reason, "sequence");

  const reordered = makeChain(3);
  [reordered[0], reordered[1]] = [reordered[1], reordered[0]];
  assert.equal(verifyChain(reordered, { hmacKeys: HMAC_KEYS }).reason, "sequence");

  const brokenLink = makeChain(3);
  brokenLink[1].prevHash = brokenLink[1].prevHash.replace(/^./, (c) => (c === "a" ? "b" : "a"));
  assert.equal(verifyChain(brokenLink, { hmacKeys: HMAC_KEYS }).reason, "prevHash");

  const replayed = makeChain(3);
  replayed.push({ ...replayed[2] });
  assert.equal(verifyChain(replayed, { hmacKeys: HMAC_KEYS }).reason, "sequence");

  const unknownKey = makeChain(2);
  unknownKey[1].keyVersion = 9;
  assert.equal(verifyChain(unknownKey, { hmacKeys: HMAC_KEYS }).reason, "keyVersion");
});

test("audit: an unredacted body is rejected even if it is internally consistent", () => {
  const body = { kind: "candidate.propose", data: { token: "raw-secret" } };
  const bodyHash = hashBody(body);
  const core = {
    sequence: 1,
    kind: body.kind,
    bodyHash,
    prevHash: GENESIS_HASH,
    at: at(1),
    keyVersion: KEY_VERSION
  };
  const event = { ...core, body, hmac: computeHmac(HMAC_KEYS[KEY_VERSION], core) };
  const result = verifyChain([event], { hmacKeys: HMAC_KEYS });
  assert.equal(result.valid, false);
  assert.equal(result.reason, "unredacted");
});

test("audit: a signed checkpoint binds boundary, head, count, time, and key version", () => {
  const events = makeChain(4);
  const checkpoint = createCheckpoint({
    events,
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(9),
    policyVersion: "audit-1"
  });
  assert.equal(checkpoint.sequence, 4);
  assert.equal(checkpoint.headHash, eventHash(events[3]));
  assert.equal(checkpoint.count, 4);
  assert.equal(checkpoint.at, at(9));
  assert.equal(checkpoint.keyVersion, KEY_VERSION);
  assert.equal(checkpoint.policyVersion, "audit-1");
  assert.equal(verifyCheckpoint(checkpoint, { hmacKeys: HMAC_KEYS }).valid, true);

  const tampered = { ...checkpoint, count: 5 };
  assert.equal(verifyCheckpoint(tampered, { hmacKeys: HMAC_KEYS }).valid, false);
  assert.equal(verifyCheckpoint({ ...checkpoint, keyVersion: 9 }, { hmacKeys: HMAC_KEYS }).valid, false);
});

test("audit: a chain continues from a trusted checkpoint and reports an external boundary", () => {
  const events = makeChain(5);
  const checkpoint = createCheckpoint({
    events: events.slice(0, 2),
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(9)
  });
  const result = verifyChain(events.slice(2), { hmacKeys: HMAC_KEYS, checkpoint });
  assert.equal(result.valid, true);
  assert.deepEqual(result.sequenceRange, { from: 3, to: 5 });
  assert.equal(result.boundary.source, "external");
  assert.equal(result.boundary.externalCheckpointProvided, true);
  assert.equal(result.boundary.checkpointSequence, 2);
  assert.equal(result.boundary.checkpointHeadHash, eventHash(events[1]));

  const foreign = createCheckpoint({
    events: makeChain(2, (index) => ({ candidateId: `other-${index}` })),
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(9)
  });
  const mismatch = verifyChain(events.slice(2), { hmacKeys: HMAC_KEYS, checkpoint: foreign });
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.reason, "prevHash");
});

test("audit: tail deletion is only provable with an external expected head", () => {
  const events = makeChain(5);
  const tip = createCheckpoint({
    events,
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(9)
  });
  const truncated = events.slice(0, 4);

  const withoutExternal = verifyChain(truncated, { hmacKeys: HMAC_KEYS });
  assert.equal(withoutExternal.valid, true);
  assert.equal(withoutExternal.boundary.tailDeletionVerifiable, false);
  assert.match(withoutExternal.boundary.note, /external|checkpoint/i);

  const withExternal = verifyChain(truncated, { hmacKeys: HMAC_KEYS, expectedHead: tip });
  assert.equal(withExternal.valid, false);
  assert.equal(withExternal.reason, "tail");
  assert.equal(withExternal.boundary.tailDeletionVerifiable, true);
});

test("audit: chain verification is bounded and does not mutate or freeze the caller's events", () => {
  const events = makeChain(3);
  const snapshot = JSON.stringify(events);
  verifyChain(events, { hmacKeys: HMAC_KEYS });
  assert.equal(JSON.stringify(events), snapshot);
  assert.equal(Object.isFrozen(events), false);
  assert.equal(Object.isFrozen(events[0]), false);

  const limited = verifyChain(events, { hmacKeys: HMAC_KEYS, maxEvents: 2 });
  assert.equal(limited.valid, false);
  assert.equal(limited.reason, "limit");
});

test("audit: retention prunes only through a verified exported checkpoint", () => {
  const events = makeChain(6);
  const checkpoint = createCheckpoint({
    events: events.slice(0, 4),
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(9)
  });

  const signed = planRetention({
    events,
    checkpoint,
    hmacKeys: HMAC_KEYS,
    retainThrough: 10,
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(9)
  });
  assert.equal(verifyCheckpoint(signed.boundary, { hmacKeys: HMAC_KEYS }).valid, true);
  assert.equal(signed.boundary.sequence, 4);
  assert.equal(signed.pruneUpTo, 4);
  assert.ok(signed.note.length > 0);
  assert.equal(signed.pruneCount, 4);
  assert.equal(signed.boundary.headHash, eventHash(events[3]));

  const capped = planRetention({
    events,
    checkpoint,
    hmacKeys: HMAC_KEYS,
    retainThrough: 2,
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(9)
  });
  assert.equal(capped.pruneUpTo, 2);
  assert.equal(capped.pruneCount, 2);

  assert.throws(
    () =>
      planRetention({ events, checkpoint: { ...checkpoint, sequence: 6 }, hmacKeys: HMAC_KEYS, retainThrough: 8 }),
    (err) => codeOf(err) === "AUDIT_CHECKPOINT_INVALID"
  );
});

test("audit: a migration boundary marks an explicit start instead of claiming history", () => {
  const boundary = createMigrationBoundary({
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(9),
    note: "legacy audit imported without integrity proof"
  });
  assert.equal(boundary.migration, true);
  assert.equal(boundary.sequence, 0);
  assert.equal(boundary.headHash, GENESIS_HASH);
  assert.equal(verifyCheckpoint(boundary, { hmacKeys: HMAC_KEYS }).valid, true);

  const events = makeChain(2);
  const result = verifyChain(events, { hmacKeys: HMAC_KEYS, checkpoint: boundary });
  assert.equal(result.valid, true);
  assert.equal(result.boundary.source, "migration");
  assert.match(result.boundary.note, /legacy|migration/i);
});
