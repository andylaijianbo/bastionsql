"use strict";

/**
 * review-180 small regression for the content-level snapshot comparison.
 *
 * Uses tiny deterministic JSON samples (no fixtures, no database, no resource
 * teardown). It proves object key ORDER is ignored while a real value change,
 * a number/string type difference, array reorder/length changes and nested
 * missing/extra keys are still rejected - and that the `datasources` ciphertext
 * rule still only accepts a real two-key decryption to the same content.
 */

const assert = require("node:assert/strict");
const { test } = require("node:test");

const { COLLECTIONS } = require("../../src/server/store/snapshot");
const { compareSnapshots, sameValue } = require("./compare");

function emptySnapshot() {
  const collections = {};
  for (const name of COLLECTIONS) collections[name] = [];
  return { collections };
}

function snapshotWith(name, rows) {
  const snapshot = emptySnapshot();
  snapshot.collections[name] = rows;
  return snapshot;
}

function fieldDifference(differences, field) {
  return differences.find((difference) => difference.field === field);
}

test("object key order is ignored while every value and key set is compared", () => {
  assert.equal(
    sameValue(
      { name: "api", definition: { path: "/p", method: "GET", limits: { maxRows: 10, timeoutMs: 2000 } } },
      { definition: { limits: { timeoutMs: 2000, maxRows: 10 }, method: "GET", path: "/p" }, name: "api" }
    ),
    true,
    "nested object key order must not change equality"
  );

  const expected = snapshotWith("apis", [
    { id: "api-1", name: "Accounts", definition: { path: "/accounts", method: "GET", limits: { maxRows: 10 } } }
  ]);
  const reordered = snapshotWith("apis", [
    { definition: { limits: { maxRows: 10 }, method: "GET", path: "/accounts" }, name: "Accounts", id: "api-1" }
  ]);
  const compared = compareSnapshots(expected, reordered);
  assert.equal(compared.equal, true, "a key-order-only change must compare equal");
  assert.deepEqual(compared.differences, []);
});

test("a real value change is still reported", () => {
  const expected = snapshotWith("apis", [{ id: "api-1", name: "Accounts" }]);
  const changed = snapshotWith("apis", [{ id: "api-1", name: "Changed" }]);
  const compared = compareSnapshots(expected, changed);
  assert.equal(compared.equal, false);
  assert.equal(fieldDifference(compared.differences, "name").collection, "apis");
});

test("a number and a string are never equal", () => {
  assert.equal(sameValue(10, "10"), false, "number 10 and string '10' must differ");
  const expected = snapshotWith("apis", [{ id: "api-1", maxRows: 10 }]);
  const changed = snapshotWith("apis", [{ id: "api-1", maxRows: "10" }]);
  const compared = compareSnapshots(expected, changed);
  assert.equal(compared.equal, false, "a type difference must be reported");
  assert.ok(fieldDifference(compared.differences, "maxRows"));
});

test("array order and length differences are still rejected", () => {
  assert.equal(sameValue(["a", "b", "c"], ["c", "b", "a"]), false, "array order must matter");
  assert.equal(sameValue(["a", "b"], ["a"]), false, "array length must matter");
  assert.equal(sameValue(["a", "b"], ["a", "b", "c"]), false, "extra array item must matter");
  assert.equal(sameValue(["a", "b"], { 0: "a", 1: "b" }), false, "an array is not an object");

  const expected = snapshotWith("apis", [{ id: "api-1", fields: ["customer_id", "balance"] }]);
  const reordered = snapshotWith("apis", [{ id: "api-1", fields: ["balance", "customer_id"] }]);
  assert.equal(compareSnapshots(expected, reordered).equal, false, "array reorder must be reported");
  const shortened = snapshotWith("apis", [{ id: "api-1", fields: ["customer_id"] }]);
  assert.equal(compareSnapshots(expected, shortened).equal, false, "array shortening must be reported");
});

test("nested missing and extra keys are still rejected", () => {
  assert.equal(sameValue({ a: { b: 1 } }, { a: {} }), false, "a nested key missing on the right must differ");
  assert.equal(sameValue({ a: {} }, { a: { b: 1 } }), false, "a nested key extra on the right must differ");
  assert.equal(sameValue({ a: 1 }, { a: 1, b: 2 }), false, "an extra top-level key must differ");
  assert.equal(sameValue({ a: 1, b: 2 }, { a: 1 }), false, "a missing top-level key must differ");

  const expected = snapshotWith("apis", [{ id: "api-1", definition: { api: { name: "n", path: "/p" } } }]);
  const missingNested = snapshotWith("apis", [{ id: "api-1", definition: { api: { name: "n" } } }]);
  const compared = compareSnapshots(expected, missingNested);
  assert.equal(compared.equal, false, "a nested key missing must be reported");
  assert.ok(fieldDifference(compared.differences, "definition"));

  const actualExtra = snapshotWith("apis", [
    { id: "api-1", definition: { api: { name: "n", path: "/p" } }, extra: true }
  ]);
  const extraDifference = compareSnapshots(expected, actualExtra).differences;
  assert.ok(
    extraDifference.some((difference) => difference.field === "extra" && /unexpected field/.test(difference.reason)),
    "an extra field must be reported"
  );
});

test("undefined and null are never conflated and a missing explicit-null field is still a difference", () => {
  assert.equal(sameValue({ x: undefined }, { x: null }), false, "nested undefined vs null must differ");
  assert.equal(sameValue({ x: null }, { x: undefined }), false, "nested null vs undefined must differ");
  assert.equal(sameValue({}, { x: undefined }), false, "a dropped undefined key must differ from no key");
  assert.equal(sameValue(undefined, null), false, "top-level undefined and null must differ");
  assert.equal(sameValue(undefined, undefined), true);
  assert.equal(sameValue(null, null), true);

  // expected carries an explicit null; actual omits the key entirely.
  const expectedNull = snapshotWith("apis", [{ id: "api-1", name: null }]);
  const actualMissing = snapshotWith("apis", [{ id: "api-1" }]);
  const missing = compareSnapshots(expectedNull, actualMissing);
  assert.equal(missing.equal, false, "a missing explicit-null field must be reported");
  assert.ok(
    missing.differences.some((difference) => difference.field === "name" && /missing in actual/.test(difference.reason)),
    "the explicit-null field must be reported as missing in actual"
  );

  // actual carries an extra explicit null; expected omits the key entirely.
  const expectedPlain = snapshotWith("apis", [{ id: "api-1" }]);
  const actualExtra = snapshotWith("apis", [{ id: "api-1", extra: null }]);
  const extra = compareSnapshots(expectedPlain, actualExtra);
  assert.equal(extra.equal, false, "an extra explicit-null field must be reported");
  assert.ok(
    extra.differences.some((difference) => difference.field === "extra" && /unexpected field/.test(difference.reason)),
    "the extra field must be reported as unexpected"
  );
});

test("a datasource ciphertext is accepted only after a real two-key decryption to the same content", () => {
  const expected = snapshotWith("datasources", [{ id: "ds-1", connectionEnc: "enc-A" }]);
  const same = snapshotWith("datasources", [{ id: "ds-1", connectionEnc: "enc-A" }]);
  assert.equal(compareSnapshots(expected, same).equal, true, "identical ciphertext needs no keys");

  const changed = snapshotWith("datasources", [{ id: "ds-1", connectionEnc: "enc-B" }]);
  const withoutKeys = compareSnapshots(expected, changed);
  assert.equal(withoutKeys.equal, false, "a ciphertext difference without keys must be refused");
  assert.ok(fieldDifference(withoutKeys.differences, "connectionEnc"));

  const cryptoOf = (map) => ({
    decryptSecret(value) {
      if (!Object.prototype.hasOwnProperty.call(map, value)) throw new Error("cannot decrypt");
      return map[value];
    }
  });
  const accepted = compareSnapshots(expected, changed, {
    sourceCrypto: cryptoOf({ "enc-A": "same-connection" }),
    targetCrypto: cryptoOf({ "enc-B": "same-connection" })
  });
  assert.equal(accepted.equal, true, "a real re-encryption to the same content must be accepted");
  assert.deepEqual(accepted.reencryptedDatasources, ["ds-1"]);

  const differentContent = compareSnapshots(expected, changed, {
    sourceCrypto: cryptoOf({ "enc-A": "connection-one" }),
    targetCrypto: cryptoOf({ "enc-B": "connection-two" })
  });
  assert.equal(differentContent.equal, false, "decrypting to a different content must be refused");

  const wrongKey = compareSnapshots(expected, changed, {
    sourceCrypto: cryptoOf({ "enc-A": "same-connection" }),
    targetCrypto: cryptoOf({})
  });
  assert.equal(wrongKey.equal, false, "a key that cannot decrypt must be refused");
});
