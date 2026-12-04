"use strict";

// Regression tests for review 48: encryption bounds, allowlist-based audit
// bodies, canonical JSON budgets, verified retention, signed head evidence,
// and the bounded async-iterable chain verifier.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  OperationsError,
  createKeyRing,
  canonicalJson,
  redactBody,
  buildEvent,
  verifyChain,
  verifyChainStream,
  createCheckpoint,
  planRetention,
  eventHash,
  hashBody,
  computeHmac,
  GENESIS_HASH
} = require("../../src/server/operations");

const HMAC_KEYS = { 1: "hmac-key-version-1" };

function codeOf(err) {
  return err instanceof OperationsError ? err.code : null;
}

function at(sequence) {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)).toISOString();
}

function makeEvent(sequence, prevHash, payload, kind = "candidate.propose") {
  return buildEvent({
    sequence,
    prevHash,
    kind,
    payload,
    at: at(sequence),
    keyVersion: 1,
    hmacKey: HMAC_KEYS[1]
  });
}

function makeChain(count, payloadFor = (index) => ({ status: 200 + index })) {
  const events = [];
  let prevHash = GENESIS_HASH;
  for (let index = 1; index <= count; index += 1) {
    const event = makeEvent(index, prevHash, payloadFor(index));
    events.push(event);
    prevHash = eventHash(event);
  }
  return events;
}

function signedCheckpoint(events) {
  return createCheckpoint({ events, hmacKey: HMAC_KEYS[1], keyVersion: 1, at: at(9), hmacKeys: HMAC_KEYS });
}

test("review48: every value that encrypts can be decrypted and the bound is enforced", () => {
  const keys = createKeyRing({ activeVersion: 2, keys: { 2: "new-secret" } });
  const max = keys.maxPlaintextBytes;

  const boundary = "a".repeat(max);
  const envelope = keys.encrypt(boundary);
  assert.ok(envelope.length <= 65536);
  assert.equal(keys.decrypt(envelope), boundary);

  assert.throws(() => keys.encrypt("a".repeat(max + 1)), (err) => codeOf(err) === "KEY_FORMAT_INVALID");
  assert.throws(() => keys.encrypt("a".repeat(33000)), (err) => codeOf(err) === "KEY_FORMAT_INVALID");

  const multibyte = "客".repeat(Math.floor(max / 3));
  assert.equal(keys.decrypt(keys.encrypt(multibyte)), multibyte);
  assert.throws(() => keys.encrypt("客".repeat(Math.ceil((max + 1) / 3))), (err) => codeOf(err) === "KEY_FORMAT_INVALID");
});

test("review48: reencrypt respects the bound and unknown options fail stably", () => {
  const keys = createKeyRing({ activeVersion: 2, keys: { 2: "new-secret" } });
  const boundary = "a".repeat(keys.maxPlaintextBytes);
  assert.equal(keys.decrypt(keys.reencrypt(keys.encrypt(boundary))), boundary);
  assert.throws(() => keys.reencrypt("plain"), (err) => codeOf(err) === "KEY_PLAINTEXT_REJECTED");
  assert.throws(
    () => keys.reencrypt("plain", { allowPlaintext: true, extra: 1 }),
    (err) => codeOf(err) === "KEY_FORMAT_INVALID"
  );
  assert.throws(
    () => createKeyRing({ activeVersion: 2, keys: { 2: "k" }, extra: 1 }),
    (err) => codeOf(err) === "KEY_CONFIG_INVALID"
  );
  assert.throws(() => keys.decrypt("kv1:2:aa", { unexpected: 1 }), (err) => codeOf(err) === "KEY_FORMAT_INVALID");
});

test("review48: keyring errors do not echo the submitted value", () => {
  const keys = createKeyRing({ activeVersion: 2, keys: { 2: "new-secret" } });
  const submitted = "super-secret-submission-value";
  assert.throws(
    () => keys.decrypt(submitted),
    (err) => codeOf(err) === "KEY_PLAINTEXT_REJECTED" && !err.message.includes(submitted)
  );
  assert.throws(
    () => keys.decrypt({}),
    (err) => codeOf(err) === "KEY_FORMAT_INVALID" && !err.message.includes("object")
  );
  assert.throws(
    () => createKeyRing({ activeVersion: 2, keys: { 2: "k" }, legacyVersion: "zz-forged-version" }),
    (err) => codeOf(err) === "KEY_CONFIG_INVALID" && !err.message.includes("zz-forged-version")
  );
});

test("review48: audit bodies copy only allowlisted fields, never raw message or hint values", () => {
  const event = makeEvent(1, GENESIS_HASH, {
    candidateId: "c-1",
    message: "password=fixture-secret SQL SELECT 1",
    hint: "Bearer fixture-token",
    sql: "SELECT 1",
    params: { a: 1 },
    connection: "postgres://u:p@h/db",
    error: new Error("boom")
  });
  const serialized = JSON.stringify(event);
  for (const secret of ["fixture-secret", "fixture-token", "SELECT 1", "postgres://", "boom"]) {
    assert.ok(!serialized.includes(secret), `audit output leaked ${secret}`);
  }
  assert.deepEqual(Object.keys(event.body.data), ["candidateId"]);
  assert.equal(event.body.data.candidateId, "c-1");
});

test("review48: audit code fields are validated and error objects are not copied", () => {
  const body = redactBody("job.failed", {
    code: "SQLAPI_NOT_FOUND",
    status: 500,
    error: new Error("boom"),
    message: "raw sql",
    jobId: "j-1"
  });
  assert.deepEqual(body.data, { code: "SQLAPI_NOT_FOUND", status: 500, jobId: "j-1" });
  const invalidCode = redactBody("job.failed", { code: "not a stable code" });
  assert.equal(invalidCode.data.code, undefined);
});

test("review48: canonicalJson enforces depth, node, and byte budgets", () => {
  let deep = { value: 1 };
  for (let index = 0; index < 40; index += 1) deep = { nested: deep };
  assert.throws(() => canonicalJson(deep), (err) => codeOf(err) === "AUDIT_CANONICAL_INVALID");

  assert.throws(
    () => canonicalJson(Array.from({ length: 25000 }, (_, index) => index)),
    (err) => codeOf(err) === "AUDIT_CANONICAL_INVALID"
  );
  assert.throws(() => canonicalJson({ big: "x".repeat(1000001) }), (err) => codeOf(err) === "AUDIT_CANONICAL_INVALID");
});

test("review48: canonicalJson rejects accessors, symbols, and dangerous keys without invoking them", () => {
  let invoked = false;
  const withGetter = {};
  Object.defineProperty(withGetter, "secret", {
    enumerable: true,
    get() {
      invoked = true;
      return "value";
    }
  });
  assert.throws(() => canonicalJson(withGetter), (err) => codeOf(err) === "AUDIT_CANONICAL_INVALID");
  assert.equal(invoked, false);

  const withSymbol = {};
  withSymbol[Symbol("s")] = 1;
  assert.throws(() => canonicalJson(withSymbol), (err) => codeOf(err) === "AUDIT_CANONICAL_INVALID");

  const protoKey = {};
  Object.defineProperty(protoKey, "__proto__", { value: 1, enumerable: true });
  assert.throws(() => canonicalJson(protoKey), (err) => codeOf(err) === "AUDIT_CANONICAL_INVALID");
});

test("review48: verifyChain rejects body keys that are outside the allowlist", () => {
  const body = { kind: "candidate.propose", data: { message: "raw sql SELECT 1" } };
  const bodyHash = hashBody(body);
  const core = { sequence: 1, kind: body.kind, bodyHash, prevHash: GENESIS_HASH, at: at(1), keyVersion: 1 };
  const event = { ...core, body, hmac: computeHmac(HMAC_KEYS[1], core) };
  const result = verifyChain([event], { hmacKeys: HMAC_KEYS });
  assert.equal(result.valid, false);
  assert.equal(result.reason, "unredacted");
});

test("review48: a non-array chain fails with a stable shape error", () => {
  const result = verifyChain("not-a-chain", { hmacKeys: HMAC_KEYS });
  assert.equal(result.valid, false);
  assert.equal(result.reason, "shape");
});

test("review48: verifyChain rejects an event with accessors without invoking them", () => {
  let invoked = false;
  const hostile = {};
  Object.defineProperty(hostile, "sequence", {
    enumerable: true,
    get() {
      invoked = true;
      return 1;
    }
  });
  const result = verifyChain([hostile], { hmacKeys: HMAC_KEYS });
  assert.equal(result.valid, false);
  assert.equal(result.reason, "canonical");
  assert.equal(invoked, false);
});

test("review48: retention refuses a tampered event inside the signed checkpoint interval", () => {
  const events = makeChain(2, (index) => ({ status: index === 1 ? 401 : 200 }));
  const checkpoint = signedCheckpoint(events);
  events[0].body.data.status = 999;

  assert.throws(
    () => planRetention({ events, checkpoint, hmacKeys: HMAC_KEYS, retainThrough: 1 }),
    (err) => codeOf(err) === "AUDIT_CHECKPOINT_INVALID"
  );
  assert.equal(verifyChain(events, { hmacKeys: HMAC_KEYS }).reason, "body");
});

test("review48: retention refuses deletion, reorder, wrong key, and a forged tail", () => {
  const deleted = makeChain(4);
  const deletedCheckpoint = signedCheckpoint(deleted);
  deleted.splice(1, 1);
  assert.throws(
    () => planRetention({ events: deleted, checkpoint: deletedCheckpoint, hmacKeys: HMAC_KEYS, retainThrough: 3 }),
    (err) => codeOf(err) === "AUDIT_CHECKPOINT_INVALID"
  );

  const reordered = makeChain(4);
  const reorderedCheckpoint = signedCheckpoint(reordered);
  [reordered[0], reordered[1]] = [reordered[1], reordered[0]];
  assert.throws(
    () => planRetention({ events: reordered, checkpoint: reorderedCheckpoint, hmacKeys: HMAC_KEYS, retainThrough: 3 }),
    (err) => codeOf(err) === "AUDIT_CHECKPOINT_INVALID"
  );

  const wrongKey = makeChain(4);
  const wrongKeyCheckpoint = signedCheckpoint(wrongKey);
  assert.throws(
    () =>
      planRetention({ events: wrongKey, checkpoint: wrongKeyCheckpoint, hmacKeys: { 1: "other" }, retainThrough: 3 }),
    (err) => codeOf(err) === "AUDIT_CHECKPOINT_INVALID"
  );

  const forged = makeChain(4);
  const forgedCheckpoint = signedCheckpoint(forged);
  forged[3].body.data.status = 999;
  assert.throws(
    () => planRetention({ events: forged, checkpoint: forgedCheckpoint, hmacKeys: HMAC_KEYS, retainThrough: 4 }),
    (err) => codeOf(err) === "AUDIT_CHECKPOINT_INVALID"
  );
});

test("review48: an unsigned expected head is not trusted external evidence", () => {
  const events = makeChain(3);
  const tip = signedCheckpoint(events);

  const unsigned = verifyChain(events.slice(0, 2), {
    hmacKeys: HMAC_KEYS,
    expectedHead: { sequence: tip.sequence, headHash: tip.headHash }
  });
  assert.equal(unsigned.valid, false);
  assert.equal(unsigned.reason, "untrustedHead");
  assert.equal(unsigned.boundary.tailDeletionVerifiable, false);

  const signed = verifyChain(events.slice(0, 2), { hmacKeys: HMAC_KEYS, expectedHead: tip });
  assert.equal(signed.valid, false);
  assert.equal(signed.reason, "tail");
  assert.equal(signed.boundary.tailDeletionVerifiable, true);
});

test("review48: createCheckpoint refuses to sign a chain that does not verify", () => {
  const events = makeChain(2);
  events[0].body.data.status = 999;
  assert.throws(() => signedCheckpoint(events), (err) => codeOf(err) === "AUDIT_CHECKPOINT_INVALID");
});

test("review48: verifyChainStream consumes an async iterable with real bounds", async () => {
  const events = makeChain(3);
  async function* source() {
    for (const event of events) yield event;
  }
  const valid = await verifyChainStream(source(), { hmacKeys: HMAC_KEYS });
  assert.equal(valid.valid, true);
  assert.equal(valid.checked, 3);

  let yielded = 0;
  async function* many() {
    let prevHash = GENESIS_HASH;
    for (let index = 1; index <= 100; index += 1) {
      const event = makeEvent(index, prevHash, { status: 200 });
      prevHash = eventHash(event);
      yielded += 1;
      yield event;
    }
  }
  const limited = await verifyChainStream(many(), { hmacKeys: HMAC_KEYS, maxEvents: 5 });
  assert.equal(limited.valid, false);
  assert.equal(limited.reason, "limit");
  assert.ok(yielded <= 6, `verifier should stop early, yielded ${yielded}`);

  async function* broken() {
    yield events[0];
    throw new Error("boom raw sql");
  }
  const failed = await verifyChainStream(broken(), { hmacKeys: HMAC_KEYS });
  assert.equal(failed.valid, false);
  assert.equal(failed.reason, "source");
  assert.ok(!JSON.stringify(failed).includes("boom"));
});
