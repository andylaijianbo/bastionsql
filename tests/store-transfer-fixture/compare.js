"use strict";

/**
 * Review-150: normalized, content-level comparison of the 13 store snapshot
 * collections.
 *
 * Every field of every record is compared. The single explicitly allowed
 * difference is `datasources.connectionEnc`: migration re-encrypts connection
 * material with the target key, so the ciphertext legitimately differs. It is
 * only accepted when the caller supplies both keys, so the decrypted connection
 * content is really decrypted and compared. Any other difference is reported.
 *
 * Object comparison is content-level and key-ORDER independent (review-180):
 * PostgreSQL JSONB does not preserve object key insertion order, so a raw
 * `JSON.stringify` comparison would report a false difference. Equality still
 * requires the same key SET, the same leaf values and types, and identical array
 * order and length; a missing or extra nested key is still a difference. Only
 * object key ORDER is ignored - never a real value, type, array or key-set
 * difference.
 */

const { COLLECTIONS } = require("../../src/server/store/snapshot");

const STABLE_KEY = Object.freeze({
  apis: (row) => row.id,
  candidates: (row) => row.id,
  approvals: (row) => row.id,
  releases: (row) => `${row.apiId}:${row.releaseNo}`,
  activations: (row) => row.id,
  consumers: (row) => row.id,
  credentials: (row) => row.id,
  bindings: (row) => row.id,
  invocations: (row) => row.id,
  datasources: (row) => row.id,
  accounts: (row) => row.id,
  authorTokens: (row) => row.tokenHash,
  auditEvents: (row) => row.id
});

function sortRecords(name, list) {
  const keyOf = STABLE_KEY[name];
  return [...list].sort((left, right) => String(keyOf(left)).localeCompare(String(keyOf(right))));
}

function sameValue(left, right) {
  // `undefined` and `null` stay distinct: the previous behavior came out of
  // `JSON.stringify`, which DROPS an `undefined` object property, so
  // `{ x: undefined }` was already different from `{ x: null }`. Only object key
  // ORDER is ignored here; no value or type is coerced.
  if (left === right) return true;
  if (left === null || right === null || left === undefined || right === undefined) return false;
  if (typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    // Arrays keep their order and length; an object is never equal to an array.
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!sameValue(left[index], right[index])) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  // Key ORDER is irrelevant; the key SET and every value are not.
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (!sameValue(left[key], right[key])) return false;
  }
  return true;
}

function compareDatasourceCiphertext(expectedRow, actualRow, sourceCrypto, targetCrypto, difference, reencrypted) {
  const encSource = expectedRow.connectionEnc === undefined ? null : expectedRow.connectionEnc;
  const encTarget = actualRow.connectionEnc === undefined ? null : actualRow.connectionEnc;
  if (encSource === encTarget) return;
  if (!sourceCrypto || !targetCrypto) {
    difference("datasources", String(expectedRow.id), "connectionEnc", {
      reason: "ciphertext differs and no source/target key pair was provided to verify it"
    });
    return;
  }
  let plainSource;
  let plainTarget;
  try {
    plainSource = sourceCrypto.decryptSecret(encSource);
  } catch {
    difference("datasources", String(expectedRow.id), "connectionEnc", {
      reason: "source ciphertext cannot be decrypted with the provided source key"
    });
    return;
  }
  try {
    plainTarget = targetCrypto.decryptSecret(encTarget);
  } catch {
    difference("datasources", String(expectedRow.id), "connectionEnc", {
      reason: "target ciphertext cannot be decrypted with the provided target key"
    });
    return;
  }
  if (plainSource !== plainTarget) {
    difference("datasources", String(expectedRow.id), "connectionEnc", {
      reason: "re-encrypted ciphertext does not decrypt to the same connection content"
    });
    return;
  }
  reencrypted.push(String(expectedRow.id));
}

function compareSnapshots(expected, actual, options = {}) {
  const { sourceCrypto, targetCrypto } = options;
  const differences = [];
  const reencryptedDatasources = [];
  const difference = (collection, id, field, detail) =>
    differences.push({ collection, id, field, ...detail });

  if (!expected || !actual || !expected.collections || !actual.collections) {
    difference("<snapshot>", null, "collections", { reason: "both snapshots must carry a collections object" });
    return { equal: false, differences, reencryptedDatasources };
  }

  for (const name of COLLECTIONS) {
    const expectedList = Array.isArray(expected.collections[name]) ? expected.collections[name] : null;
    const actualList = Array.isArray(actual.collections[name]) ? actual.collections[name] : null;
    if (!expectedList || !actualList) {
      difference(name, null, "<collection>", { reason: "collection must be an array on both sides" });
      continue;
    }
    const expectedSorted = sortRecords(name, expectedList);
    const actualSorted = sortRecords(name, actualList);
    if (expectedSorted.length !== actualSorted.length) {
      difference(name, null, "<length>", { expected: expectedSorted.length, actual: actualSorted.length });
    }
    const actualByKey = new Map(actualSorted.map((row) => [String(STABLE_KEY[name](row)), row]));
    for (const expectedRow of expectedSorted) {
      const key = String(STABLE_KEY[name](expectedRow));
      const actualRow = actualByKey.get(key);
      if (!actualRow) {
        difference(name, key, "<record>", { reason: "missing in actual" });
        continue;
      }
      for (const field of Object.keys(expectedRow)) {
        if (name === "datasources" && field === "connectionEnc") continue;
        if (!Object.prototype.hasOwnProperty.call(actualRow, field)) {
          // An explicit expected field (including an explicit `null`) that the
          // actual row does not carry must never be read as a value match.
          difference(name, key, field, { reason: "missing in actual" });
          continue;
        }
        if (!sameValue(expectedRow[field], actualRow[field])) {
          difference(name, key, field, { expected: expectedRow[field], actual: actualRow[field] });
        }
      }
      for (const field of Object.keys(actualRow)) {
        if (name === "datasources" && field === "connectionEnc") continue;
        if (!Object.prototype.hasOwnProperty.call(expectedRow, field)) {
          difference(name, key, field, { reason: "unexpected field in actual" });
        }
      }
      if (name === "datasources") {
        compareDatasourceCiphertext(
          expectedRow,
          actualRow,
          sourceCrypto,
          targetCrypto,
          difference,
          reencryptedDatasources
        );
      }
    }
    const expectedKeys = new Set(expectedSorted.map((row) => String(STABLE_KEY[name](row))));
    for (const actualRow of actualSorted) {
      const key = String(STABLE_KEY[name](actualRow));
      if (!expectedKeys.has(key)) difference(name, key, "<record>", { reason: "only present in actual" });
    }
  }

  return { equal: differences.length === 0, differences, reencryptedDatasources };
}

module.exports = { STABLE_KEY, compareSnapshots, sameValue, sortRecords };
