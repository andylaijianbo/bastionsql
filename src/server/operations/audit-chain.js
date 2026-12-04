"use strict";

const crypto = require("node:crypto");
const { OPERATIONS_CODES, OperationsError } = require("./errors");

const GENESIS_HASH = "0".repeat(64);
const KIND_REGEX = /^[a-z][a-z0-9._-]{0,63}$/;
const CODE_REGEX = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const HEX64_REGEX = /^[0-9a-f]{64}$/;
const ISO_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const CONTROL_REGEX = /[\u0000-\u001f\u007f]/;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const CANONICAL_DEPTH = 32;
const CANONICAL_NODES = 20000;
const CANONICAL_BYTES = 1000000;
const DEFAULT_MAX_EVENTS = 10000;
const DEFAULT_MAX_BYTES = 8000000;
const DEFAULT_STREAM_DEADLINE_MS = 30000;
const MAX_STREAM_DEADLINE_MS = 600000;
const STREAM_CLEANUP_TIMEOUT_MS = 50;
const MAX_FIELD_STRING = 256;

// Explicit audit body field allowlist. A key is copied only when it is named
// here; the kind's own list is merged with the common safe fields. Raw
// message/hint/error text is never copied regardless of how it is named.
const COMMON_FIELDS = [
  "actor",
  "team",
  "environment",
  "code",
  "phase",
  "count",
  "status",
  "outcome",
  "durationMs",
  "policyVersion",
  "keyVersion"
];
const EVENT_FIELDS = {
  "candidate.propose": ["candidateId", "apiId", "definitionHash", "baseReleaseNo", "proposedVia"],
  "candidate.approve": ["candidateId", "apiId", "ruleId", "definitionHash", "policyHash"],
  "candidate.request_changes": ["candidateId", "apiId"],
  "candidate.activate": ["candidateId", "apiId", "releaseNo", "definitionHash"],
  "candidate.stale": ["candidateId", "apiId", "baseReleaseNo"],
  "api.create": ["apiId", "ownerTeam"],
  "api.rollback": ["apiId", "fromReleaseNo", "toReleaseNo", "releaseNo"],
  "binding.create": ["bindingId", "consumerId", "apiId"],
  "binding.revoke": ["bindingId", "consumerId", "apiId"],
  "consumer.create": ["consumerId", "kind", "team"],
  "credential.issue": ["consumerId", "credentialId", "keyVersion"],
  "credential.revoke": ["consumerId", "credentialId"],
  "key.rotate": ["previousVersion", "count"],
  "job.failed": ["jobId", "attempt", "phase"],
  "job.completed": ["jobId", "attempt", "phase", "durationMs"],
  "audit.checkpoint": ["headSequence", "count"]
};
const DEFAULT_FIELDS = ["actor", "team", "environment", "code", "phase", "count", "status", "outcome", "durationMs"];

const FIELD_SETS = new Map();
const DEFAULT_FIELD_SET = new Set(DEFAULT_FIELDS);
function allowedFieldsFor(kind) {
  // Only known kinds are cached, so an arbitrary kind string cannot grow the
  // cache without bound. Unknown kinds share one frozen default set.
  const known = EVENT_FIELDS[kind];
  if (!known) return DEFAULT_FIELD_SET;
  if (!FIELD_SETS.has(kind)) {
    FIELD_SETS.set(kind, new Set([...known, ...COMMON_FIELDS]));
  }
  return FIELD_SETS.get(kind);
}

function canonicalError(message, details = {}) {
  return new OperationsError(OPERATIONS_CODES.AUDIT_CANONICAL_INVALID, message, details);
}

function canonicalJson(value) {
  const seen = new Set();
  let nodes = 0;
  let bytes = 0;

  function budget(chunk) {
    bytes += Buffer.byteLength(chunk, "utf8");
    if (bytes > CANONICAL_BYTES) throw canonicalError("Canonical JSON exceeds the byte budget");
    return chunk;
  }

  function encode(node, depth) {
    if (depth > CANONICAL_DEPTH) throw canonicalError("Canonical JSON exceeds the depth budget");
    nodes += 1;
    if (nodes > CANONICAL_NODES) throw canonicalError("Canonical JSON exceeds the node budget");

    if (node === null) return budget("null");
    const type = typeof node;
    if (type === "boolean") return budget(node ? "true" : "false");
    if (type === "number") {
      if (!Number.isFinite(node)) throw canonicalError("Numbers must be finite");
      return budget(Object.is(node, -0) ? "0" : JSON.stringify(node));
    }
    if (type === "string") return budget(JSON.stringify(node));
    if (type !== "object") throw canonicalError(`Unsupported value type '${type}'`);
    if (seen.has(node)) throw canonicalError("Cyclic values cannot be canonicalized");

    const symbols = Object.getOwnPropertySymbols(node);
    if (symbols.length > 0) throw canonicalError("Symbol-keyed properties cannot be canonicalized");

    seen.add(node);
    try {
      if (Array.isArray(node)) {
        const parts = [];
        for (let index = 0; index < node.length; index += 1) {
          if (!(index in node)) throw canonicalError("Sparse arrays cannot be canonicalized");
          const descriptor = Object.getOwnPropertyDescriptor(node, String(index));
          if (!descriptor || descriptor.get || descriptor.set) {
            throw canonicalError("Accessor properties cannot be canonicalized");
          }
          parts.push(encode(descriptor.value, depth + 1));
        }
        return budget(`[${parts.join(",")}]`);
      }
      const proto = Object.getPrototypeOf(node);
      if (proto !== Object.prototype && proto !== null) {
        throw canonicalError("Only plain objects can be canonicalized");
      }
      const keys = Object.keys(node).sort();
      const parts = [];
      for (const key of keys) {
        if (DANGEROUS_KEYS.has(key)) throw canonicalError(`Key '${key}' cannot be canonicalized`);
        const descriptor = Object.getOwnPropertyDescriptor(node, key);
        if (!descriptor || descriptor.get || descriptor.set) {
          throw canonicalError("Accessor properties cannot be canonicalized");
        }
        parts.push(`${JSON.stringify(key)}:${encode(descriptor.value, depth + 1)}`);
      }
      return budget(`{${parts.join(",")}}`);
    } finally {
      seen.delete(node);
    }
  }

  return encode(value, 0);
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function hashBody(body) {
  return sha256Hex(canonicalJson(body));
}

function keyMaterial(key, code = OPERATIONS_CODES.AUDIT_EVENT_INVALID) {
  if (Buffer.isBuffer(key) && key.length > 0) return key;
  if (typeof key === "string" && key !== "") return key;
  throw new OperationsError(code, "An HMAC key is required");
}

function computeHmac(hmacKey, core) {
  return crypto.createHmac("sha256", keyMaterial(hmacKey)).update(canonicalJson(core), "utf8").digest("hex");
}

function eventCore(event) {
  return {
    sequence: event.sequence,
    kind: event.kind,
    bodyHash: event.bodyHash,
    prevHash: event.prevHash,
    at: event.at,
    keyVersion: event.keyVersion
  };
}

function eventHash(event) {
  return sha256Hex(
    canonicalJson({
      sequence: event.sequence,
      kind: event.kind,
      body: event.body,
      bodyHash: event.bodyHash,
      prevHash: event.prevHash,
      hmac: event.hmac,
      keyVersion: event.keyVersion,
      at: event.at
    })
  );
}

function normalizeFieldValue(key, value) {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string") {
    if (value.length > MAX_FIELD_STRING || CONTROL_REGEX.test(value)) return undefined;
    if (key === "code" && !CODE_REGEX.test(value)) return undefined;
    return value;
  }
  if (type === "number") return Number.isFinite(value) ? value : undefined;
  if (type === "boolean") return value;
  return undefined;
}

function redactBody(kind, payload) {
  if (typeof kind !== "string" || !KIND_REGEX.test(kind)) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "Invalid audit event kind");
  }
  const allowed = allowedFieldsFor(kind);
  const data = {};
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    for (const key of Object.keys(payload)) {
      if (!allowed.has(key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(payload, key);
      if (!descriptor || descriptor.get || descriptor.set) continue;
      const value = normalizeFieldValue(key, descriptor.value);
      if (value !== undefined) data[key] = value;
    }
  }
  return { kind, data };
}

function unknownBodyFields(kind, data) {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return true;
  const allowed = allowedFieldsFor(kind);
  for (const key of Object.keys(data)) {
    if (!allowed.has(key)) return true;
    if (normalizeFieldValue(key, data[key]) === undefined) return true;
  }
  return false;
}

function buildEvent(options = {}) {
  const { sequence, prevHash, kind, payload, at, keyVersion, hmacKey } = options;
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "Event sequence must be a positive integer");
  }
  const effectivePrev = prevHash === undefined || prevHash === null ? GENESIS_HASH : prevHash;
  if (typeof effectivePrev !== "string" || (effectivePrev !== GENESIS_HASH && !HEX64_REGEX.test(effectivePrev))) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "prevHash must be a 64-character hex hash");
  }
  if (typeof at !== "string" || !ISO_REGEX.test(at)) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "Event time must be an ISO-8601 UTC string");
  }
  if (!Number.isInteger(keyVersion) || keyVersion < 1) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "keyVersion must be a positive integer");
  }
  const body = redactBody(kind, payload);
  const bodyHash = hashBody(body);
  const core = { sequence, kind, bodyHash, prevHash: effectivePrev, at, keyVersion };
  const hmac = computeHmac(hmacKey, core);
  return { sequence, kind, body, bodyHash, prevHash: effectivePrev, hmac, keyVersion, at };
}

function resolveHmacKey(hmacKeys, keyVersion) {
  if (!hmacKeys) return null;
  if (typeof hmacKeys === "function") return hmacKeys(keyVersion) || null;
  if (hmacKeys instanceof Map) return hmacKeys.get(String(keyVersion)) || null;
  if (typeof hmacKeys === "object") return hmacKeys[String(keyVersion)] || null;
  return null;
}

function isValidEventShape(event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) return false;
  if (!Number.isInteger(event.sequence) || event.sequence < 1) return false;
  if (typeof event.kind !== "string" || !KIND_REGEX.test(event.kind)) return false;
  if (!event.body || typeof event.body !== "object" || Array.isArray(event.body)) return false;
  if (event.body.kind !== event.kind) return false;
  if (typeof event.bodyHash !== "string" || !HEX64_REGEX.test(event.bodyHash)) return false;
  if (typeof event.prevHash !== "string" || (event.prevHash !== GENESIS_HASH && !HEX64_REGEX.test(event.prevHash))) {
    return false;
  }
  if (typeof event.hmac !== "string" || !HEX64_REGEX.test(event.hmac)) return false;
  if (!Number.isInteger(event.keyVersion) || event.keyVersion < 1) return false;
  if (typeof event.at !== "string" || !ISO_REGEX.test(event.at)) return false;
  return true;
}

function checkpointCore(checkpoint) {
  return {
    sequence: checkpoint.sequence,
    headHash: checkpoint.headHash,
    count: checkpoint.count,
    at: checkpoint.at,
    keyVersion: checkpoint.keyVersion,
    policyVersion: checkpoint.policyVersion === undefined ? null : checkpoint.policyVersion,
    migration: checkpoint.migration === true,
    note: checkpoint.note === undefined ? null : checkpoint.note
  };
}

function verifyCheckpoint(checkpoint, options = {}) {
  if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)) {
    return { valid: false, reason: "shape" };
  }
  if (!Number.isInteger(checkpoint.sequence) || checkpoint.sequence < 0) return { valid: false, reason: "shape" };
  if (typeof checkpoint.headHash !== "string" || !HEX64_REGEX.test(checkpoint.headHash)) {
    return { valid: false, reason: "shape" };
  }
  if (!Number.isInteger(checkpoint.count) || checkpoint.count < 0) return { valid: false, reason: "shape" };
  if (typeof checkpoint.at !== "string" || !ISO_REGEX.test(checkpoint.at)) return { valid: false, reason: "shape" };
  if (!Number.isInteger(checkpoint.keyVersion) || checkpoint.keyVersion < 1) return { valid: false, reason: "shape" };
  if (typeof checkpoint.hmac !== "string" || !HEX64_REGEX.test(checkpoint.hmac)) return { valid: false, reason: "shape" };
  if (checkpoint.policyVersion !== undefined && checkpoint.policyVersion !== null && typeof checkpoint.policyVersion !== "string") {
    return { valid: false, reason: "shape" };
  }
  if (checkpoint.note !== undefined && checkpoint.note !== null && typeof checkpoint.note !== "string") {
    return { valid: false, reason: "shape" };
  }
  const key = resolveHmacKey(options.hmacKeys, checkpoint.keyVersion);
  if (!key) return { valid: false, reason: "keyVersion" };
  if (computeHmac(key, checkpointCore(checkpoint)) !== checkpoint.hmac) return { valid: false, reason: "hmac" };
  return { valid: true, reason: null };
}

function hmacKeysFor(hmacKeys, hmacKey, keyVersion) {
  if (hmacKeys) return hmacKeys;
  return { [String(keyVersion)]: hmacKey };
}

// A checkpoint is only created for a chain that verifies from its own start
// (genesis, or a caller-supplied trusted start) to the head being signed.
function createCheckpoint(options = {}) {
  const { events, hmacKey, keyVersion, at, policyVersion = null, note = null, hmacKeys, start } = options;
  if (!Array.isArray(events) || events.length === 0) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID, "A checkpoint needs at least one event");
  }
  if (typeof at !== "string" || !ISO_REGEX.test(at)) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID, "Checkpoint time must be an ISO-8601 UTC string");
  }
  if (!Number.isInteger(keyVersion) || keyVersion < 1) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID, "Checkpoint keyVersion must be a positive integer");
  }
  const keys = hmacKeysFor(hmacKeys, hmacKey, keyVersion);
  const verified = verifyChain(events, { hmacKeys: keys, checkpoint: start || null });
  if (!verified.valid) {
    throw new OperationsError(
      OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID,
      `Refusing to sign a chain that does not verify (${verified.reason})`
    );
  }
  const last = events[events.length - 1];
  const startSequence = start && Number.isInteger(start.sequence) ? start.sequence : 0;
  const checkpoint = {
    sequence: last.sequence,
    headHash: eventHash(last),
    count: startSequence + events.length,
    at,
    keyVersion,
    policyVersion,
    migration: false,
    note
  };
  checkpoint.hmac = computeHmac(hmacKey, checkpointCore(checkpoint));
  return checkpoint;
}

function createMigrationBoundary(options = {}) {
  const { hmacKey, keyVersion, at, note = null } = options;
  if (typeof at !== "string" || !ISO_REGEX.test(at)) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID, "Migration boundary time must be ISO-8601 UTC");
  }
  if (!Number.isInteger(keyVersion) || keyVersion < 1) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID, "keyVersion must be a positive integer");
  }
  const boundary = {
    sequence: 0,
    headHash: GENESIS_HASH,
    count: 0,
    at,
    keyVersion,
    policyVersion: null,
    migration: true,
    note: note || "explicit migration start"
  };
  boundary.hmac = computeHmac(hmacKey, checkpointCore(boundary));
  return boundary;
}

function createChainVerifier(options = {}) {
  const maxEvents = Number.isInteger(options.maxEvents) && options.maxEvents > 0 ? options.maxEvents : DEFAULT_MAX_EVENTS;
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;
  const maxDurationMs =
    Number.isInteger(options.maxDurationMs) && options.maxDurationMs > 0 ? options.maxDurationMs : null;
  const clock = typeof options.clock === "function" ? options.clock : () => Date.now();
  const startedAt = clock();
  const checkpoint = options.checkpoint || null;
  const expectedHead = options.expectedHead || null;
  const errors = [];
  const boundary = {
    source: "none",
    externalCheckpointProvided: false,
    checkpointSequence: null,
    checkpointHeadHash: null,
    checkpointCount: null,
    checkpointAt: null,
    checkpointKeyVersion: null,
    headSequence: null,
    headHash: null,
    count: 0,
    tailDeletionVerifiable: false,
    note:
      "No trusted external checkpoint was supplied; a database-internal head cannot prove the whole chain or a tail deletion."
  };

  let expectedSequence = 1;
  let expectedPrev = GENESIS_HASH;
  let checked = 0;
  let bytes = 0;
  let last = null;
  let firstSequence = null;
  let failure = null;
  let finished = false;

  function fail(reason, detail = {}) {
    if (!failure) {
      failure = reason;
      errors.push({ code: reason, ...detail });
    }
    return false;
  }

  if (checkpoint) {
    const verified = verifyCheckpoint(checkpoint, { hmacKeys: options.hmacKeys });
    if (!verified.valid) {
      fail("checkpoint", { reason: verified.reason });
    } else {
      boundary.externalCheckpointProvided = true;
      boundary.checkpointSequence = checkpoint.sequence;
      boundary.checkpointHeadHash = checkpoint.headHash;
      boundary.checkpointCount = checkpoint.count;
      boundary.checkpointAt = checkpoint.at;
      boundary.checkpointKeyVersion = checkpoint.keyVersion;
      if (checkpoint.migration) {
        boundary.source = "migration";
        boundary.note =
          "Chain starts at an explicitly declared migration boundary; earlier legacy events are not covered and are not claimed as tamper-proof.";
      } else {
        boundary.source = "external";
        boundary.note = "Verified from a trusted external checkpoint; anything before the checkpoint is outside this boundary.";
        expectedSequence = checkpoint.sequence + 1;
        expectedPrev = checkpoint.headHash;
      }
    }
  }

  let expectedHeadVerified = false;
  if (expectedHead) {
    const verifiedHead = verifyCheckpoint(expectedHead, { hmacKeys: options.hmacKeys });
    if (verifiedHead.valid) {
      expectedHeadVerified = true;
      boundary.tailDeletionVerifiable = true;
    } else {
      fail("untrustedHead", { reason: verifiedHead.reason });
    }
  }

  function push(event) {
    if (failure || finished) return { valid: false, reason: failure || "finished", checked };
    if (checked + 1 > maxEvents) {
      fail("limit", { limit: "maxEvents", maxEvents });
      return { valid: false, reason: "limit", checked };
    }
    if (maxDurationMs !== null && clock() - startedAt > maxDurationMs) {
      fail("limit", { limit: "maxDurationMs", maxDurationMs });
      return { valid: false, reason: "limit", checked };
    }
    let eventBytes;
    try {
      // Canonicalize first: this rejects accessors without invoking them and
      // enforces the depth/node/byte budget before any field is read.
      eventBytes = Buffer.byteLength(canonicalJson(event), "utf8");
    } catch (err) {
      fail("canonical", {});
      return { valid: false, reason: "canonical", checked };
    }
    if (!isValidEventShape(event)) {
      fail("shape", { sequence: event && event.sequence });
      return { valid: false, reason: "shape", checked };
    }
    bytes += eventBytes;
    if (bytes > maxBytes) {
      fail("limit", { limit: "maxBytes", maxBytes });
      return { valid: false, reason: "limit", checked };
    }
    if (unknownBodyFields(event.kind, event.body.data)) {
      fail("unredacted", { sequence: event.sequence });
      return { valid: false, reason: "unredacted", checked };
    }
    if (event.sequence !== expectedSequence) {
      fail("sequence", { expected: expectedSequence, actual: event.sequence });
      return { valid: false, reason: "sequence", checked };
    }
    if (event.prevHash !== expectedPrev) {
      fail("prevHash", { sequence: event.sequence });
      return { valid: false, reason: "prevHash", checked };
    }
    if (event.bodyHash !== hashBody(event.body)) {
      fail("body", { sequence: event.sequence });
      return { valid: false, reason: "body", checked };
    }
    const key = resolveHmacKey(options.hmacKeys, event.keyVersion);
    if (!key) {
      fail("keyVersion", { sequence: event.sequence, keyVersion: event.keyVersion });
      return { valid: false, reason: "keyVersion", checked };
    }
    if (event.hmac !== computeHmac(key, eventCore(event))) {
      fail("hmac", { sequence: event.sequence });
      return { valid: false, reason: "hmac", checked };
    }
    if (firstSequence === null) firstSequence = event.sequence;
    expectedPrev = eventHash(event);
    expectedSequence = event.sequence + 1;
    last = event;
    checked += 1;
    return { valid: true, reason: null, checked };
  }

  function finish() {
    if (finished) {
      return { valid: failure === null, reason: failure, checked, errors, sequenceRange: range(), boundary };
    }
    finished = true;
    if (!failure) {
      if (last) {
        boundary.headSequence = last.sequence;
        boundary.headHash = eventHash(last);
      } else if (checkpoint) {
        boundary.headSequence = checkpoint.sequence;
        boundary.headHash = checkpoint.headHash;
      }
      boundary.count = checked;
      if (expectedHead && expectedHeadVerified) {
        if (boundary.headSequence !== expectedHead.sequence || boundary.headHash !== expectedHead.headHash) {
          fail("tail", { expected: expectedHead.sequence, actual: boundary.headSequence });
        }
      }
    }
    return { valid: failure === null, reason: failure, checked, errors, sequenceRange: range(), boundary };
  }

  function range() {
    return {
      from: firstSequence,
      to: last ? last.sequence : checkpoint ? checkpoint.sequence : null
    };
  }

  function finishSourceError() {
    fail("source", {});
    return finish();
  }

  function markFailure(reason, detail = {}) {
    fail(reason, detail);
    return { valid: false, reason };
  }

  return { push, finish, finishSourceError, markFailure };
}

function verifyChain(events, options = {}) {
  const verifier = createChainVerifier(options);
  if (!Array.isArray(events)) {
    verifier.markFailure("shape", {});
    return verifier.finish();
  }
  for (const event of events) {
    const result = verifier.push(event);
    if (!result.valid) break;
  }
  return verifier.finish();
}

// Bounding timers must keep the event loop alive while a verification is in
// flight, otherwise an awaited step could never settle. Every timer created
// here is cleared as soon as its race settles, so nothing lingers afterwards.
function boundTimer(ms, onFire) {
  return setTimeout(onFire, ms);
}

// Races one iterator step against an absolute deadline and an optional abort
// signal. The timer is always cleared, and nothing here can hang forever.
async function raceStep(stepPromise, timeoutMs, signal) {
  let timer = null;
  let onAbort = null;
  const racers = [
    stepPromise.then(
      (value) => ({ kind: "value", value }),
      (error) => ({ kind: "error", error })
    ),
    new Promise((resolve) => {
      timer = boundTimer(Math.max(0, timeoutMs), () => resolve({ kind: "timeout" }));
    })
  ];
  if (signal) {
    racers.push(
      new Promise((resolve) => {
        if (signal.aborted) {
          resolve({ kind: "abort" });
          return;
        }
        onAbort = () => resolve({ kind: "abort" });
        signal.addEventListener("abort", onAbort, { once: true });
      })
    );
  }
  try {
    return await Promise.race(racers);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

// Cleanup is bounded: an iterator whose return() never settles cannot hold the
// caller forever. An arbitrary third-party Promise cannot be forcibly
// destroyed, so the unresolved step is simply abandoned after the deadline.
async function cleanupIterator(iterator) {
  if (!iterator || typeof iterator.return !== "function") return;
  let timer = null;
  try {
    await Promise.race([
      Promise.resolve().then(() => iterator.return()),
      new Promise((resolve) => {
        timer = boundTimer(STREAM_CLEANUP_TIMEOUT_MS, () => resolve("cleanup-timeout"));
      })
    ]);
  } catch (err) {
    // Cleanup errors are ignored; the caller already has a stable result.
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function verifyChainStream(source, options = {}) {
  if (
    source === null ||
    source === undefined ||
    (typeof source[Symbol.asyncIterator] !== "function" && typeof source[Symbol.iterator] !== "function")
  ) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "source must be an iterable or async iterable");
  }
  let maxDurationMs = DEFAULT_STREAM_DEADLINE_MS;
  if (options.maxDurationMs !== undefined && options.maxDurationMs !== null) {
    if (!Number.isInteger(options.maxDurationMs) || options.maxDurationMs < 1 || options.maxDurationMs > MAX_STREAM_DEADLINE_MS) {
      throw new OperationsError(
        OPERATIONS_CODES.AUDIT_EVENT_INVALID,
        `maxDurationMs must be an integer between 1 and ${MAX_STREAM_DEADLINE_MS}`
      );
    }
    maxDurationMs = options.maxDurationMs;
  }
  const signal = options.signal;
  if (
    signal !== undefined &&
    signal !== null &&
    (typeof signal !== "object" || typeof signal.aborted !== "boolean" || typeof signal.addEventListener !== "function")
  ) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "signal must be an AbortSignal");
  }

  const verifier = createChainVerifier(options);
  const iterator =
    typeof source[Symbol.asyncIterator] === "function" ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
  const deadlineAt = Date.now() + maxDurationMs;
  try {
    for (;;) {
      if (signal && signal.aborted) {
        verifier.markFailure("aborted");
        break;
      }
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        verifier.markFailure("timeout");
        break;
      }
      const step = await raceStep(Promise.resolve().then(() => iterator.next()), remaining, signal);
      if (step.kind === "timeout") {
        verifier.markFailure("timeout");
        break;
      }
      if (step.kind === "abort") {
        verifier.markFailure("aborted");
        break;
      }
      if (step.kind === "error") {
        verifier.markFailure("source");
        break;
      }
      const value = step.value;
      if (!value || typeof value !== "object") {
        verifier.markFailure("source");
        break;
      }
      if (value.done) break;
      if (!verifier.push(value.value).valid) break;
    }
  } finally {
    await cleanupIterator(iterator);
  }
  return verifier.finish();
}

function planRetention(options = {}) {
  const { events, start = null, checkpoint, hmacKeys, retainThrough, hmacKey = null, keyVersion = null } = options;
  if (!Array.isArray(events)) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "events must be an array");
  }
  if (!Number.isInteger(retainThrough) || retainThrough < 0) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "retainThrough must be a non-negative integer");
  }
  if (start) {
    const startVerified = verifyCheckpoint(start, { hmacKeys });
    if (!startVerified.valid) {
      throw new OperationsError(
        OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID,
        `Retention start boundary does not verify (${startVerified.reason})`
      );
    }
  }
  const verified = verifyCheckpoint(checkpoint, { hmacKeys });
  if (!verified.valid) {
    throw new OperationsError(
      OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID,
      `Retention needs a verified exported checkpoint (${verified.reason})`
    );
  }

  const startSequence = start ? start.sequence : 0;
  if (checkpoint.sequence < startSequence) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID, "Retention checkpoint is older than the start boundary");
  }

  // The whole interval between the trusted start and the signed end checkpoint
  // must verify, and the covered head must equal the checkpoint head.
  const covered = events.filter((event) => event && event.sequence > startSequence && event.sequence <= checkpoint.sequence);
  const chainCheck = verifyChain(covered, { hmacKeys, checkpoint: start || null, expectedHead: checkpoint });
  if (!chainCheck.valid) {
    throw new OperationsError(
      OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID,
      `Retention interval does not verify (${chainCheck.reason})`
    );
  }

  const pruneUpTo = Math.min(retainThrough, checkpoint.sequence);
  if (pruneUpTo <= startSequence) {
    // Signed boundaries are not replayable against an already pruned range.
    return {
      pruneUpTo: startSequence,
      pruneCount: 0,
      boundary: start || null,
      note: "Nothing new to prune; a signed boundary cannot re-authorize the same range."
    };
  }
  if (!Buffer.isBuffer(hmacKey) && (typeof hmacKey !== "string" || hmacKey === "")) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID, "A signed retention boundary requires hmacKey");
  }
  if (!Number.isInteger(keyVersion) || keyVersion < 1) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID, "A signed retention boundary requires keyVersion");
  }
  const prunedPrefix = covered.filter((event) => event.sequence <= pruneUpTo);
  const boundary = createCheckpoint({
    events: prunedPrefix,
    start: start || null,
    hmacKey,
    keyVersion,
    at: options.at || checkpoint.at,
    hmacKeys
  });
  return {
    pruneUpTo,
    pruneCount: prunedPrefix.length,
    boundary,
    note: "Deletion must only happen after this signed boundary is stored outside the audit database."
  };
}

module.exports = {
  GENESIS_HASH,
  CANONICAL_LIMITS: { depth: CANONICAL_DEPTH, nodes: CANONICAL_NODES, bytes: CANONICAL_BYTES },
  canonicalJson,
  redactBody,
  hashBody,
  computeHmac,
  eventHash,
  buildEvent,
  verifyChain,
  verifyChainStream,
  createChainVerifier,
  verifyCheckpoint,
  createCheckpoint,
  createMigrationBoundary,
  planRetention
};
