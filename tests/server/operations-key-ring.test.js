"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { createKeyRing, OperationsError } = require("../../src/server/operations");

function codeOf(err) {
  return err instanceof OperationsError ? err.code : null;
}

function legacyEnvelope(secretMaterial, plaintext) {
  const key = crypto.createHash("sha256").update(String(secretMaterial)).digest();
  const iv = Buffer.alloc(12, 7);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  let ciphertext = cipher.update(plaintext, "utf8", "hex");
  ciphertext += cipher.final("hex");
  const tag = cipher.getAuthTag().toString("hex");
  return `enc:${iv.toString("hex")}:${tag}:${ciphertext}`;
}

function ring(overrides = {}) {
  return createKeyRing({
    activeVersion: 2,
    keys: { 1: "legacy-secret", 2: "new-secret" },
    legacyVersion: 1,
    ...overrides
  });
}

test("keyring: encrypt/decrypt round trip uses a versioned envelope", () => {
  const keys = ring();
  const envelope = keys.encrypt("hello-secret");
  assert.match(envelope, /^kv1:2:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
  assert.equal(keys.decrypt(envelope), "hello-secret");
  assert.deepEqual(keys.inspect(envelope), { format: "v1", version: "2" });
  assert.equal(keys.activeVersion, "2");
  assert.deepEqual(keys.versions(), ["1", "2"]);
});

test("keyring: unknown envelope version fails without falling back", () => {
  const keys = ring();
  const envelope = keys.encrypt("value");
  const swapped = envelope.replace("kv1:2:", "kv1:9:");
  assert.throws(() => keys.decrypt(swapped), (err) => codeOf(err) === "KEY_UNKNOWN_VERSION");
});

test("keyring: tampered ciphertext, tag, IV, or version fails authentication", () => {
  const keys = ring();
  const envelope = keys.encrypt("value");
  const [prefix, version, iv, tag, ciphertext] = envelope.split(":");

  const flip = (hex) => (hex[0] === "a" ? "b" : "a") + hex.slice(1);
  const cases = [
    `${prefix}:${version}:${flip(iv)}:${tag}:${ciphertext}`,
    `${prefix}:${version}:${iv}:${flip(tag)}:${ciphertext}`,
    `${prefix}:${version}:${iv}:${tag}:${flip(ciphertext)}`,
    `${prefix}:1:${iv}:${tag}:${ciphertext}`
  ];
  for (const tampered of cases) {
    assert.throws(
      () => keys.decrypt(tampered),
      (err) => ["KEY_DECRYPT_FAILED", "KEY_FORMAT_INVALID"].includes(codeOf(err)),
      `expected authentication failure for ${tampered}`
    );
  }
});

test("keyring: malformed envelopes are rejected with a stable format error", () => {
  const keys = ring();
  const valid = keys.encrypt("value");
  const [prefix, version, iv, tag, ciphertext] = valid.split(":");
  const bad = [
    "kv1",
    `${prefix}:${version}:${iv.toUpperCase()}:${tag}:${ciphertext}`,
    `${prefix}:${version}:${iv}:${tag}`,
    `${prefix}:${version}:${iv}:${tag}:${ciphertext}:extra`,
    `${prefix}:${version}:${iv}:${tag}:zz`,
    `${prefix}::${iv}:${tag}:${ciphertext}`,
    `${prefix}:${"9".repeat(40)}:${iv}:${tag}:${ciphertext}`,
    `${prefix}:${version}:${iv}:${tag}:${"a".repeat(70000)}`
  ];
  for (const value of bad) {
    assert.throws(() => keys.decrypt(value), (err) => codeOf(err) === "KEY_FORMAT_INVALID", value);
  }
  assert.throws(() => keys.decrypt(1234), (err) => codeOf(err) === "KEY_FORMAT_INVALID");
});

test("keyring: unencrypted values are rejected unless plaintext migration is explicit", () => {
  const keys = ring();
  assert.throws(() => keys.decrypt("plain-value"), (err) => codeOf(err) === "KEY_PLAINTEXT_REJECTED");
  assert.throws(() => keys.decrypt("not-an-envelope"), (err) => codeOf(err) === "KEY_PLAINTEXT_REJECTED");
  assert.equal(keys.decrypt("plain-value", { allowPlaintext: true }), "plain-value");
  assert.throws(() => keys.decrypt(""), (err) => codeOf(err) === "KEY_PLAINTEXT_REJECTED");
});

test("keyring: the legacy enc envelope needs an explicit legacy version", () => {
  const legacy = legacyEnvelope("legacy-secret", "legacy-value");

  const withoutLegacy = createKeyRing({ activeVersion: 2, keys: { 1: "legacy-secret", 2: "new-secret" } });
  assert.throws(() => withoutLegacy.decrypt(legacy), (err) => codeOf(err) === "KEY_LEGACY_UNCONFIGURED");

  const wrongVersion = createKeyRing({ activeVersion: 2, keys: { 2: "new-secret" }, legacyVersion: 2 });
  assert.throws(() => wrongVersion.decrypt(legacy), (err) => codeOf(err) === "KEY_DECRYPT_FAILED");

  const correct = ring();
  assert.equal(correct.decrypt(legacy), "legacy-value");
  assert.deepEqual(correct.inspect(legacy), { format: "legacy", version: null });
});

test("keyring: reencrypt moves an old envelope onto the active version", () => {
  const keys = ring({
    activeVersion: 3,
    keys: { 1: "legacy-secret", 2: "new-secret", 3: "newest-secret" },
    legacyVersion: 1
  });
  const legacy = legacyEnvelope("legacy-secret", "legacy-value");
  const upgraded = keys.reencrypt(legacy);
  assert.match(upgraded, /^kv1:3:/);
  assert.equal(keys.decrypt(upgraded), "legacy-value");

  const current = keys.encrypt("value-2");
  const reupgraded = keys.reencrypt(current);
  assert.match(reupgraded, /^kv1:3:/);
  assert.equal(keys.decrypt(reupgraded), "value-2");
});

test("keyring: instances are isolated and do not expose raw key material", () => {
  const a = ring();
  const b = createKeyRing({ activeVersion: 2, keys: { 2: "different-secret" } });
  assert.throws(() => b.decrypt(a.encrypt("value")), (err) => codeOf(err) === "KEY_DECRYPT_FAILED");

  assert.equal(typeof a.getKey, "undefined");
  assert.equal(typeof a.keyFor, "undefined");
  assert.ok(!JSON.stringify(a).includes("new-secret"));
  assert.ok(!JSON.stringify(a).includes("legacy-secret"));

  const fingerprint = a.versionFingerprint("2");
  assert.match(fingerprint, /^[0-9a-f]{16}$/);
  assert.notEqual(fingerprint, "new-secret");
  assert.equal(a.versionFingerprint("2"), a.versionFingerprint("2"));
});

test("keyring: the caller's key object is copied and later mutation does not change behaviour", () => {
  const keys = { 1: "legacy-secret", 2: "new-secret" };
  const keysRing = createKeyRing({ activeVersion: 2, keys, legacyVersion: 1 });
  const envelope = keysRing.encrypt("value");
  keys[2] = "mutated-secret";
  assert.equal(keysRing.decrypt(envelope), "value");
});

test("keyring: invalid configuration is rejected", () => {
  const bad = [
    { activeVersion: 2, keys: {} },
    { activeVersion: 2, keys: { 1: "only-old" } },
    { activeVersion: 2, keys: { 2: "" } },
    { activeVersion: 2, keys: { 2: null } },
    { activeVersion: "bad version", keys: { "bad version": "x" } },
    { activeVersion: 2, keys: { 1: "a", 1.0: "b" } },
    { activeVersion: 2, keys: { 2: "x" }, legacyVersion: 5 }
  ];
  for (const config of bad) {
    assert.throws(() => createKeyRing(config), (err) => codeOf(err) === "KEY_CONFIG_INVALID", JSON.stringify(config));
  }
});
