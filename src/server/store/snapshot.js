"use strict";

/**
 * Backend-neutral, versioned store snapshot (review-75/78/80).
 *
 * Every public entry captures its inputs SYNCHRONOUSLY, before any await or
 * queueing: options are read through descriptors into a frozen plain object and
 * the snapshot is deep-copied by a bounded walker. After that nothing reads the
 * caller's object again, so a later mutation of the caller's snapshot or options
 * cannot change what is imported.
 *
 * The walker counts records, UTF-8 bytes, nodes and depth incrementally and
 * aborts as soon as a budget is exceeded (no whole-input JSON.stringify first).
 * One monotonic (performance.now) deadline covers the whole operation —
 * validation, queueing, connection, transaction, every record and the check
 * before COMMIT — and is never reset between steps.
 */

const { CODES, KernelError } = require("../../kernel/errors");

const SNAPSHOT_VERSION = 1;

const COLLECTIONS = Object.freeze([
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
]);

const DEFAULT_BUDGETS = Object.freeze({
  maxTotalRecords: 200000,
  maxBytes: 64 * 1024 * 1024,
  batchSize: 500,
  totalTimeoutMs: 120000
});

/** Hard upper bounds: a budget can be tightened but never made meaningless. */
const BUDGET_LIMITS = Object.freeze({
  maxTotalRecords: 10000000,
  maxBytes: 2 * 1024 * 1024 * 1024,
  batchSize: 100000,
  totalTimeoutMs: 60 * 60 * 1000
});

const MAX_DEPTH = 64;
const MAX_NODES = 5000000;

const EXPORT_OPTION_KEYS = ["maxTotalRecords", "maxBytes", "batchSize", "totalTimeoutMs"];
const IMPORT_OPTION_KEYS = [...EXPORT_OPTION_KEYS, "crypto", "sourceCrypto", "reencrypt", "allowNonEmpty"];

const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

// Credential ciphertext envelope written by createSecretBox():
//   enc:<12-byte iv hex 24>:<16-byte gcm tag hex 32>:<ciphertext hex even>
// The legacy crypto helpers return a non-`enc:` string unchanged, so the
// snapshot layer must validate the envelope itself instead of trusting
// `decryptSecret` to reject a malformed value.
const HEX_PATTERN = /^[0-9a-fA-F]+$/;
const CIPHER_IV_HEX = 24;
const CIPHER_TAG_HEX = 32;

function snapshotError(message, details = {}) {
  return new KernelError(CODES.SQLAPI_VALIDATION_FAILED, message, details);
}

/** Monotonic clock: a wall-clock rollback can never extend a deadline. */
function monotonicNow() {
  return performance.now();
}

/**
 * Races a promise against the remaining budget of a snapshot deadline. The
 * underlying work keeps its own `assertAlive` guards, so a late settlement can
 * never publish anything after the caller already saw the timeout.
 */
function raceDeadline(promise, deadline, phase) {
  if (!deadline) return promise;
  const left = deadline.remaining();
  if (left <= 0) {
    promise.then(
      () => {},
      () => {}
    );
    return Promise.reject(deadline.expiredError(phase));
  }
  let timer = null;
  const guard = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(deadline.expiredError(phase)), left);
    if (timer && typeof timer.unref === "function") timer.unref();
  });
  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function describeValue(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const type = typeof value;
  if (type === "number" && !Number.isFinite(value)) return "non-finite number";
  if (type === "string") return `string(${value.length})`;
  return type;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Descriptor-safe option capture: accessors are rejected before they run, symbol
 * keys and unknown keys are refused, and the result is a frozen plain object.
 */
function readOptions(options, allowedKeys, label) {
  if (options === undefined || options === null) return Object.freeze({});
  if (!isPlainObject(options)) throw snapshotError(`${label} must be a plain object`);
  if (Object.getOwnPropertySymbols(options).length > 0) throw snapshotError(`${label} carries symbol keys`);
  const captured = {};
  for (const key of Object.getOwnPropertyNames(options)) {
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (!descriptor || typeof descriptor.get === "function" || typeof descriptor.set === "function") {
      throw snapshotError(`${label}.${key} is an accessor property, which is not allowed`);
    }
    if (!allowedKeys.includes(key)) throw snapshotError(`${label} has an unknown option '${key}'`);
    captured[key] = descriptor.value;
  }
  return Object.freeze(captured);
}

function assertBudgetValue(value, name, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw snapshotError(`${name} must be a positive safe integer (received ${describeValue(value)})`);
  }
  if (value > BUDGET_LIMITS[name]) {
    throw snapshotError(`${name} must not exceed the hard limit of ${BUDGET_LIMITS[name]}`);
  }
  return value;
}

/**
 * Parses the strict `enc:` envelope. Anything that is not a well-formed
 * AES-256-GCM envelope (wrong prefix, part count, hex, lengths, or an empty
 * ciphertext) is refused here — a malformed string must never reach the DB.
 */
function parseSnapshotCiphertext(value, label) {
  if (typeof value !== "string" || !value.startsWith("enc:")) {
    throw snapshotError(`${label} does not carry encrypted connection material`);
  }
  const parts = value.split(":");
  if (parts.length !== 4) {
    throw snapshotError(`${label} carries malformed encrypted connection material`);
  }
  const [, ivHex, tagHex, cipherHex] = parts;
  const wellFormed =
    ivHex.length === CIPHER_IV_HEX &&
    HEX_PATTERN.test(ivHex) &&
    tagHex.length === CIPHER_TAG_HEX &&
    HEX_PATTERN.test(tagHex) &&
    cipherHex.length > 0 &&
    cipherHex.length % 2 === 0 &&
    HEX_PATTERN.test(cipherHex);
  if (!wellFormed) {
    throw snapshotError(`${label} carries malformed encrypted connection material`);
  }
  return { ivHex, tagHex, cipherHex };
}

/** Decrypts and requires the plaintext to be a JSON connection object. */
function decryptConnectionObject(crypto, encrypted, label) {
  let plaintext;
  try {
    plaintext = crypto.decryptSecret(encrypted);
  } catch {
    throw snapshotError(`${label} cannot be decrypted with the target key; a wrong key is not an empty connection`);
  }
  if (typeof plaintext !== "string") {
    throw snapshotError(`${label} does not decrypt to a JSON connection object`);
  }
  let parsed;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw snapshotError(`${label} does not decrypt to a JSON connection object`);
  }
  if (!isPlainObject(parsed)) {
    throw snapshotError(`${label} does not decrypt to a JSON connection object`);
  }
  return parsed;
}

/**
 * The store instance key is authoritative. A per-import crypto provider would
 * let a caller substitute a fake decryptor and import ciphertext the target can
 * never use, so it is refused instead of silently ignored.
 */
function assertNoCryptoOverride(options = {}) {
  if (options.crypto !== undefined) {
    throw snapshotError(
      "snapshot import does not accept a crypto override; the store instance key is authoritative"
    );
  }
}

/**
 * Decrypts a stored datasource connection for a reader. A failure is a stable,
 * redacted error: silently returning an empty connection would hand the caller
 * a datasource it cannot use while hiding that its key no longer matches.
 */
function readStoredConnection(crypto, encrypted, id) {
  if (encrypted === null || encrypted === undefined) return {};
  if (!crypto || typeof crypto.decryptSecret !== "function") {
    throw snapshotError(`datasource '${id}' connection material cannot be read without the store key`);
  }
  const label = `datasource '${id}'`;
  let plaintext;
  try {
    plaintext = crypto.decryptSecret(encrypted);
  } catch {
    throw snapshotError(`${label} connection material cannot be decrypted with this store's key`);
  }
  if (typeof plaintext !== "string") {
    throw snapshotError(`${label} connection material is not a JSON connection object`);
  }
  let parsed;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw snapshotError(`${label} connection material is not a JSON connection object`);
  }
  if (!isPlainObject(parsed)) {
    throw snapshotError(`${label} connection material is not a JSON connection object`);
  }
  return parsed;
}

function normalizeBudgets(options = {}) {
  return {
    maxTotalRecords: assertBudgetValue(options.maxTotalRecords, "maxTotalRecords", DEFAULT_BUDGETS.maxTotalRecords),
    maxBytes: assertBudgetValue(options.maxBytes, "maxBytes", DEFAULT_BUDGETS.maxBytes),
    batchSize: assertBudgetValue(options.batchSize, "batchSize", DEFAULT_BUDGETS.batchSize),
    totalTimeoutMs: assertBudgetValue(options.totalTimeoutMs, "totalTimeoutMs", DEFAULT_BUDGETS.totalTimeoutMs)
  };
}

/** One monotonic deadline for the whole public operation. */
function createSnapshotDeadline(totalTimeoutMs, label) {
  const budget = assertBudgetValue(totalTimeoutMs, "totalTimeoutMs", DEFAULT_BUDGETS.totalTimeoutMs);
  const started = monotonicNow();
  const expired = (phase) => {
    const error = snapshotError(`${label} exceeded its total budget of ${budget} ms`);
    error.timedOut = true;
    error.deadlineLabel = label;
    if (phase) error.phase = phase;
    return error;
  };
  return {
    budget,
    assertAlive(phase) {
      if (monotonicNow() - started >= budget) throw expired(phase);
    },
    expiredError(phase) {
      return expired(phase);
    },
    /** A lock wait bounded by this budget is a timeout even if the SQL layer raises BUSY. */
    lockError(phase) {
      const error = snapshotError(`${label} could not acquire the database lock within its budget`);
      error.timedOut = true;
      error.deadlineLabel = label;
      error.phase = phase || "lock";
      return error;
    },
    remaining() {
      return Math.max(0, budget - (monotonicNow() - started));
    },
    step(value, phase) {
      const left = budget - (monotonicNow() - started);
      if (left <= 0) throw expired(phase);
      return Math.max(1, Math.min(value, left));
    }
  };
}

/* ------------------------------------------------------- bounded capture ---- */

/**
 * Bounded, descriptor-safe deep copy. Counts records/bytes/nodes/depth while
 * walking and throws as soon as a limit is exceeded, so an oversized or
 * hostile input is rejected before any large allocation completes. Sparse
 * arrays, extra array properties, symbol keys, accessors, functions, cycles and
 * exotic prototypes are all refused; `toJSON` is never consulted.
 */
function captureValue(value, path, budgets, state) {
  state.deadline.assertAlive();
  state.nodes += 1;
  if (state.nodes > MAX_NODES) throw snapshotError(`${path} exceeds the maximum node count`);

  if (value === null) return null;
  const type = typeof value;
  if (type === "string") {
    state.bytes += Buffer.byteLength(value, "utf8");
    if (state.bytes > budgets.maxBytes) {
      throw snapshotError(`${path} exceeds the ${budgets.maxBytes} byte budget`);
    }
    return value;
  }
  if (type === "number") {
    if (!Number.isFinite(value)) throw snapshotError(`${path} contains a non-finite number`);
    return value;
  }
  if (type === "boolean") return value;
  if (type === "undefined") throw snapshotError(`${path} contains an explicit undefined value`);
  if (type !== "object") throw snapshotError(`${path} contains an unsupported ${type} value`);

  if (state.seen.has(value)) throw snapshotError(`${path} contains a cycle`);
  if (state.depth + 1 > MAX_DEPTH) throw snapshotError(`${path} exceeds the maximum nesting depth`);
  if (Object.getOwnPropertySymbols(value).length > 0) throw snapshotError(`${path} carries symbol keys`);

  state.seen.add(value);
  state.depth += 1;
  try {
    if (Array.isArray(value)) {
      const names = Object.getOwnPropertyNames(value);
      for (const name of names) {
        const descriptor = Object.getOwnPropertyDescriptor(value, name);
        if (!descriptor || typeof descriptor.get === "function" || typeof descriptor.set === "function") {
          throw snapshotError(`${path}.${name} is an accessor property, which is not allowed`);
        }
      }
      const extra = names.filter((name) => name !== "length" && !/^\d+$/.test(name));
      if (extra.length > 0) throw snapshotError(`${path} carries an unexpected array property '${extra[0]}'`);
      if (value.length > budgets.maxTotalRecords) {
        throw snapshotError(`${path} has ${value.length} entries, above the ${budgets.maxTotalRecords} record budget`);
      }
      const copy = [];
      for (let index = 0; index < value.length; index++) {
        if (!Object.prototype.hasOwnProperty.call(value, index)) throw snapshotError(`${path} is a sparse array`);
        copy.push(captureValue(value[index], `${path}[${index}]`, budgets, state));
      }
      return copy;
    }
    if (!isPlainObject(value)) throw snapshotError(`${path} is not a plain object`);
    for (const key of Object.getOwnPropertyNames(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || typeof descriptor.get === "function" || typeof descriptor.set === "function") {
        throw snapshotError(`${path}.${key} is an accessor property, which is not allowed`);
      }
      if (typeof descriptor.value === "function") throw snapshotError(`${path}.${key} is a function, which is not allowed`);
    }
    const copy = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      copy[key] = captureValue(value[key], `${path}.${key}`, budgets, state);
    }
    return copy;
  } finally {
    state.depth -= 1;
    state.seen.delete(value);
  }
}

/**
 * Synchronous entry capture: options parsed strictly, then the snapshot copied
 * and validated against one monotonic deadline. Nothing here awaits, so the
 * caller cannot mutate the input while it is being read.
 */
function prepareSnapshotInput(snapshot, options, optionKeys, label) {
  const rawOptions = readOptions(options, optionKeys, `${label} options`);
  const budgets = normalizeBudgets(rawOptions);
  const deadline = createSnapshotDeadline(budgets.totalTimeoutMs, label);
  const copied = captureValue(snapshot, "snapshot", budgets, {
    deadline,
    nodes: 0,
    bytes: 0,
    depth: 0,
    seen: new Set()
  });
  if (!isPlainObject(copied)) throw snapshotError("snapshot must be a plain object");
  if (copied.snapshotVersion !== SNAPSHOT_VERSION) {
    throw snapshotError(
      `unsupported snapshotVersion ${describeValue(copied.snapshotVersion)}; this build supports ${SNAPSHOT_VERSION}`
    );
  }
  if (!isPlainObject(copied.collections)) throw snapshotError("snapshot.collections must be a plain object");
  const collections = copied.collections;
  for (const key of Object.getOwnPropertyNames(collections)) {
    if (!COLLECTIONS.includes(key)) throw snapshotError(`unknown snapshot collection '${key}'`);
  }
  for (const name of COLLECTIONS) {
    if (!Array.isArray(collections[name])) throw snapshotError(`snapshot collection '${name}' must be an array`);
  }
  const stats = validateSnapshotContent(collections, budgets, deadline);
  return { snapshot: copied, collections, budgets, deadline, options: rawOptions, stats };
}

/* --------------------------------------------------------- record contract -- */

const T = {
  string: (value) => typeof value === "string" && value.length > 0,
  optionalString: (value) => value === null || value === undefined || typeof value === "string",
  integer: (value) => Number.isSafeInteger(value),
  optionalInteger: (value) => value === null || value === undefined || Number.isSafeInteger(value),
  releaseNo: (value) => Number.isSafeInteger(value) && value > 0,
  array: (value) => Array.isArray(value),
  object: (value) => isPlainObject(value),
  time: (value) => value === null || value === undefined || (typeof value === "string" && ISO_PATTERN.test(value))
};

const RECORD_CONTRACT = Object.freeze({
  apis: { id: T.string, activeReleaseNo: T.optionalInteger, updatedAt: T.time },
  candidates: { id: T.string, apiId: T.string, state: T.string, baseReleaseNo: T.optionalInteger, createdAt: T.time },
  approvals: { id: T.string, candidateId: T.string, decision: T.optionalString, at: T.time },
  releases: { apiId: T.string, releaseNo: T.releaseNo, candidateId: T.optionalString, activatedAt: T.time },
  activations: { id: T.string, apiId: T.string, fromReleaseNo: T.optionalInteger, toReleaseNo: T.optionalInteger, at: T.time },
  consumers: { id: T.string, kind: T.optionalString, createdAt: T.time },
  credentials: { id: T.string, consumerId: T.optionalString, tokenHash: T.optionalString, createdAt: T.time },
  bindings: { id: T.string, consumerId: T.optionalString, apiId: T.optionalString, allowedFields: T.array },
  invocations: { id: T.string, releaseNo: T.optionalInteger, rowCount: T.optionalInteger, at: T.time },
  datasources: { id: T.string, connectionEnc: T.optionalString },
  accounts: { id: T.string, roles: T.array, status: T.optionalString },
  authorTokens: { tokenHash: T.string, accountId: T.optionalString, roles: T.array },
  auditEvents: { id: T.string, action: T.string, details: T.object, at: T.time }
});

function assertUnique(items, keyOf, label) {
  const seen = new Set();
  for (const item of items) {
    const key = keyOf(item);
    if (key === null || key === undefined || String(key).length === 0) {
      throw snapshotError(`${label} contains an entry without its required identity`);
    }
    const composite = String(key);
    if (seen.has(composite)) throw snapshotError(`${label} contains a duplicate identity '${composite}'`);
    seen.add(composite);
  }
}

function assertReference(items, foreignKeys, foreignOf, label) {
  for (const item of items) {
    const ref = foreignOf(item);
    if (ref === null || ref === undefined) continue;
    if (!foreignKeys.has(String(ref))) {
      throw snapshotError(`${label} references '${ref}', which is not present in the snapshot`);
    }
  }
}

/**
 * Backend-neutral record contract: runs on the private copy only, so every
 * backend accepts and rejects exactly the same logical input (no backend may
 * rely on its own SQL constraints to be the first line of defence).
 */
function validateSnapshotContent(collections, budgets, deadline) {
  let records = 0;
  let bytes = 0;
  for (const name of COLLECTIONS) {
    deadline.assertAlive();
    const items = collections[name];
    records += items.length;
    if (records > budgets.maxTotalRecords) {
      throw snapshotError(`snapshot has more than ${budgets.maxTotalRecords} records`);
    }
    const contract = RECORD_CONTRACT[name];
    for (const item of items) {
      deadline.assertAlive();
      if (!isPlainObject(item)) throw snapshotError(`${name} contains a non-object record`);
      for (const [field, check] of Object.entries(contract)) {
        if (!check(item[field])) {
          throw snapshotError(`${name} record '${item.id ?? item.tokenHash ?? "<unknown>"}' has an invalid '${field}'`);
        }
      }
      bytes += Buffer.byteLength(JSON.stringify(item), "utf8");
      if (bytes > budgets.maxBytes) {
        throw snapshotError(`${name} exceeds the ${budgets.maxBytes} byte budget`);
      }
    }
  }

  assertUnique(collections.apis, (item) => item.id, "apis");
  assertUnique(collections.candidates, (item) => item.id, "candidates");
  assertUnique(collections.approvals, (item) => item.id, "approvals");
  assertUnique(collections.releases, (item) => `${item.apiId}:${item.releaseNo}`, "releases");
  assertUnique(collections.activations, (item) => item.id, "activations");
  assertUnique(collections.consumers, (item) => item.id, "consumers");
  assertUnique(collections.credentials, (item) => item.id, "credentials");
  assertUnique(collections.bindings, (item) => item.id, "bindings");
  assertUnique(collections.invocations, (item) => item.id, "invocations");
  assertUnique(collections.datasources, (item) => item.id, "datasources");
  assertUnique(collections.accounts, (item) => item.id, "accounts");
  assertUnique(collections.authorTokens, (item) => item.tokenHash, "authorTokens");
  assertUnique(collections.auditEvents, (item) => item.id, "auditEvents");

  const apiIds = new Set(collections.apis.map((item) => String(item.id)));
  const candidateIds = new Set(collections.candidates.map((item) => String(item.id)));
  const consumerIds = new Set(collections.consumers.map((item) => String(item.id)));
  const accountIds = new Set(collections.accounts.map((item) => String(item.id)));
  assertReference(collections.candidates, apiIds, (item) => item.apiId, "candidates");
  assertReference(collections.approvals, candidateIds, (item) => item.candidateId, "approvals");
  assertReference(collections.releases, apiIds, (item) => item.apiId, "releases");
  assertReference(collections.activations, apiIds, (item) => item.apiId, "activations");
  assertReference(collections.credentials, consumerIds, (item) => item.consumerId, "credentials");
  assertReference(collections.bindings, consumerIds, (item) => item.consumerId, "bindings");
  assertReference(collections.bindings, apiIds, (item) => item.apiId, "bindings");
  assertReference(collections.authorTokens, accountIds, (item) => item.accountId, "authorTokens");

  return { records, bytes };
}

/** Shared export counter: one record/byte budget across every collection. */
function createExportCounter(budgets, deadline) {
  const stats = { records: 0, bytes: 0 };
  return {
    add(record, phase = "read") {
      deadline.assertAlive(phase);
      stats.records += 1;
      stats.bytes += Buffer.byteLength(JSON.stringify(record), "utf8");
      if (stats.records > budgets.maxTotalRecords) {
        throw snapshotError(`snapshot export exceeds the ${budgets.maxTotalRecords} record budget`);
      }
      if (stats.bytes > budgets.maxBytes) {
        throw snapshotError(`snapshot export exceeds the ${budgets.maxBytes} byte budget`);
      }
      return record;
    },
    stats
  };
}

function assertEmptyImportAllowed(options = {}) {
  if (options.allowNonEmpty === true) {
    throw snapshotError("importing into a non-empty target is not supported");
  }
}

function assertSnapshotCiphertexts(collections, crypto) {
  if (!crypto || typeof crypto.decryptSecret !== "function") {
    throw snapshotError("snapshot import requires the store instance key to decrypt connection material");
  }
  for (const datasource of collections.datasources) {
    const encrypted = datasource.connectionEnc;
    if (encrypted === null || encrypted === undefined) continue;
    const label = `datasource '${datasource.id}'`;
    parseSnapshotCiphertext(encrypted, label);
    decryptConnectionObject(crypto, encrypted, label);
  }
}

function reencryptConnections(collections, sourceCrypto, targetCrypto) {
  if (!sourceCrypto || typeof sourceCrypto.decryptSecret !== "function") {
    throw snapshotError("reencrypt requires an explicit source crypto provider");
  }
  if (!targetCrypto || typeof targetCrypto.encryptSecret !== "function" || typeof targetCrypto.decryptSecret !== "function") {
    throw snapshotError("reencrypt requires the store instance key");
  }
  for (const datasource of collections.datasources) {
    const encrypted = datasource.connectionEnc;
    if (encrypted === null || encrypted === undefined) continue;
    const label = `datasource '${datasource.id}'`;
    parseSnapshotCiphertext(encrypted, label);
    let plaintext;
    try {
      plaintext = sourceCrypto.decryptSecret(encrypted);
    } catch {
      throw snapshotError(`${label} cannot be decrypted with the provided source key`);
    }
    if (typeof plaintext !== "string") throw snapshotError(`${label} does not decrypt to a JSON connection object`);
    let parsed;
    try {
      parsed = JSON.parse(plaintext);
    } catch {
      throw snapshotError(`${label} does not decrypt to a JSON connection object`);
    }
    if (!isPlainObject(parsed)) throw snapshotError(`${label} does not decrypt to a JSON connection object`);
    const reencrypted = targetCrypto.encryptSecret(JSON.stringify(parsed));
    parseSnapshotCiphertext(reencrypted, label);
    // The re-encrypted value must be readable by the target instance key: a
    // provider that encrypts but cannot decrypt its own output is refused
    // before any row is inserted.
    decryptConnectionObject(targetCrypto, reencrypted, label);
    datasource.connectionEnc = reencrypted;
  }
  return collections;
}

function countSnapshotRecords(prepared) {
  const collections = prepared.collections || prepared;
  let total = 0;
  for (const name of COLLECTIONS) total += collections[name].length;
  return total;
}

/** Compatibility wrapper: capture + validate (used by tests and diagnostics). */
function validateSnapshot(snapshot, options = {}) {
  const prepared = prepareSnapshotInput(snapshot, options, EXPORT_OPTION_KEYS, "snapshot validation");
  return { budgets: prepared.budgets, totalRecords: prepared.stats.records, bytes: prepared.stats.bytes };
}

module.exports = {
  BUDGET_LIMITS,
  COLLECTIONS,
  DEFAULT_BUDGETS,
  EXPORT_OPTION_KEYS,
  IMPORT_OPTION_KEYS,
  SNAPSHOT_VERSION,
  assertEmptyImportAllowed,
  assertNoCryptoOverride,
  assertSnapshotCiphertexts,
  countSnapshotRecords,
  createExportCounter,
  createSnapshotDeadline,
  decryptConnectionObject,
  describeValue,
  monotonicNow,
  normalizeBudgets,
  parseSnapshotCiphertext,
  prepareSnapshotInput,
  readStoredConnection,
  readOptions,
  raceDeadline,
  reencryptConnections,
  snapshotError,
  validateSnapshot
};
