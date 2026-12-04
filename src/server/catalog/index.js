"use strict";

// Independent OpenAPI foundation. It builds a consumer-scoped OpenAPI 3.1
// document from a trusted read-only repository interface. It is not wired into
// HTTP yet; route hosting, authentication transport, and example execution
// belong to the later G6 integration with its own review.

const { CATALOG_CODES, CatalogError } = require("./errors");
const {
  fail,
  isPlainObject,
  assertPlainObject,
  checkNoAccessorsOrDangerousKeys,
  safeString,
  boundedInteger,
  optionalText,
  validateServerUrl
} = require("./guards");
const { toolNameForApi, apiIdForToolName, API_ID_REGEX } = require("./naming");
const { buildDocument } = require("./openapi");
const { takeSnapshot, REASON } = require("./snapshot");

const ENVIRONMENTS = Object.freeze(["dev", "test", "prod"]);
const SUPPORTED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const OPTION_KEYS = new Set([
  "info",
  "servers",
  "deadlineMs",
  "maxApis",
  "maxBytes",
  "maxFieldsPerApi",
  "maxParamsPerApi",
  "maxReads",
  "maxBindings",
  "maxAllowedFields",
  "maxArrayLength",
  "maxDefinitionNodes",
  "maxDefinitionDepth",
  "maxDefinitionBytes",
  "enforcedLimits",
  "now",
  "deadlineClock"
]);
const ENFORCED_LIMIT_KEYS = new Set(["defaultMaxRows", "maxMaxRows", "defaultTimeoutMs", "maxTimeoutMs"]);
const INFO_KEYS = new Set(["title", "version", "description"]);
const SERVER_KEYS = new Set(["url", "description"]);
const PARAM_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PATH_PARAM_REGEX = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const RESERVED_PARAM_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const COLON_SEGMENT_REGEX = /^:([A-Za-z_][A-Za-z0-9_]*)$/;

const DEFAULTS = Object.freeze({
  deadlineMs: 200,
  maxApis: 100,
  maxBytes: 512000,
  maxFieldsPerApi: 500,
  maxParamsPerApi: 100,
  maxReads: 200,
  maxBindings: 200,
  maxAllowedFields: 500,
  maxArrayLength: 2000,
  maxDefinitionNodes: 20000,
  maxDefinitionDepth: 16,
  maxDefinitionBytes: 1000000
});
const DEFAULT_ENFORCED_LIMITS = Object.freeze({
  defaultMaxRows: 100,
  maxMaxRows: 1000,
  defaultTimeoutMs: 3000,
  maxTimeoutMs: 5000
});

const BINDING_FIELDS = ["id", "consumerId", "apiId", "environment", "revokedAt", "expiresAt", "status"];
const CONSUMER_FIELDS = ["id", "status"];
const CREDENTIAL_FIELDS = ["id", "consumerId", "status", "revokedAt", "expiresAt"];

function configFail() {
  fail(CATALOG_CODES.CATALOG_CONFIG_INVALID, "Catalog configuration is invalid");
}

function unauthorized() {
  fail(CATALOG_CODES.CATALOG_UNAUTHORIZED, "Consumer is not authorized for the catalog");
}

function definitionFail() {
  fail(CATALOG_CODES.CATALOG_DEFINITION_INVALID, "API definition is not valid for catalog generation");
}

function limitFail() {
  fail(CATALOG_CODES.CATALOG_LIMIT_EXCEEDED, "Catalog limit exceeded");
}

function readFailed() {
  return new CatalogError(CATALOG_CODES.CATALOG_READ_FAILED, "Catalog read failed");
}

// Outer-record reads use descriptors so an accessor is never executed. Nested
// values are handed to takeSnapshot, which applies the same rule at every level.
function safeReadFields(record, keys) {
  if (!isPlainObject(record)) return null;
  const out = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor) {
      out[key] = undefined;
      continue;
    }
    if (descriptor.get || descriptor.set) return null;
    out[key] = descriptor.value;
  }
  return out;
}

function snapshotOrFail(value, limits) {
  const snapshot = takeSnapshot(value, limited(limits));
  if (snapshot.ok) return snapshot.value;
  if (snapshot.reason === REASON.LIMIT) limitFail();
  definitionFail();
}

function limited(limits) {
  return {
    maxDepth: limits.maxDefinitionDepth,
    maxNodes: limits.maxDefinitionNodes,
    maxBytes: limits.maxDefinitionBytes,
    maxArray: limits.maxArrayLength,
    maxString: Math.min(limits.maxDefinitionBytes, 100000)
  };
}

function normalizeInfo(raw) {
  assertPlainObject(raw, CATALOG_CODES.CATALOG_CONFIG_INVALID, "Catalog configuration is invalid");
  checkNoAccessorsOrDangerousKeys(raw, CATALOG_CODES.CATALOG_CONFIG_INVALID, "Catalog configuration is invalid");
  for (const key of Object.keys(raw)) {
    if (!INFO_KEYS.has(key)) configFail();
  }
  const info = {
    title: safeString(raw.title, {
      code: CATALOG_CODES.CATALOG_CONFIG_INVALID,
      message: "Catalog configuration is invalid",
      max: 200
    }),
    version: safeString(raw.version, {
      code: CATALOG_CODES.CATALOG_CONFIG_INVALID,
      message: "Catalog configuration is invalid",
      max: 64,
      pattern: /^[0-9A-Za-z._-]+$/
    })
  };
  const description = optionalText(raw.description, { max: 2000 });
  if (description !== null) info.description = description;
  return info;
}

function normalizeServers(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 8) configFail();
  return raw.map((server) => {
    assertPlainObject(server, CATALOG_CODES.CATALOG_CONFIG_INVALID, "Catalog configuration is invalid");
    checkNoAccessorsOrDangerousKeys(server, CATALOG_CODES.CATALOG_CONFIG_INVALID, "Catalog configuration is invalid");
    for (const key of Object.keys(server)) {
      if (!SERVER_KEYS.has(key)) configFail();
    }
    const normalized = { url: validateServerUrl(server.url) };
    const description = optionalText(server.description, { max: 200 });
    if (description !== null) normalized.description = description;
    return normalized;
  });
}

function normalizeEnforcedLimits(raw) {
  if (raw === undefined) return { ...DEFAULT_ENFORCED_LIMITS };
  assertPlainObject(raw, CATALOG_CODES.CATALOG_CONFIG_INVALID, "Catalog configuration is invalid");
  checkNoAccessorsOrDangerousKeys(raw, CATALOG_CODES.CATALOG_CONFIG_INVALID, "Catalog configuration is invalid");
  for (const key of Object.keys(raw)) {
    if (!ENFORCED_LIMIT_KEYS.has(key)) configFail();
  }
  const limits = { ...DEFAULT_ENFORCED_LIMITS };
  for (const key of Object.keys(raw)) {
    limits[key] = boundedInteger(raw[key], {
      code: CATALOG_CODES.CATALOG_CONFIG_INVALID,
      message: "Catalog configuration is invalid",
      min: 1,
      max: 1000000
    });
  }
  if (limits.defaultMaxRows > limits.maxMaxRows || limits.defaultTimeoutMs > limits.maxTimeoutMs) configFail();
  return limits;
}

function normalizeOptions(options) {
  assertPlainObject(options, CATALOG_CODES.CATALOG_CONFIG_INVALID, "Catalog configuration is invalid");
  checkNoAccessorsOrDangerousKeys(options, CATALOG_CODES.CATALOG_CONFIG_INVALID, "Catalog configuration is invalid");
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.has(key)) configFail();
  }
  if (options.now !== undefined && typeof options.now !== "function") configFail();
  if (options.deadlineClock !== undefined && typeof options.deadlineClock !== "function") configFail();
  const code = CATALOG_CODES.CATALOG_CONFIG_INVALID;
  const message = "Catalog configuration is invalid";
  const integerOption = (value, fallback, min, max) =>
    value === undefined ? fallback : boundedInteger(value, { code, message, min, max });
  return {
    info: normalizeInfo(options.info),
    servers: normalizeServers(options.servers),
    deadlineMs: integerOption(options.deadlineMs, DEFAULTS.deadlineMs, 1, 60000),
    maxApis: integerOption(options.maxApis, DEFAULTS.maxApis, 1, 1000),
    maxBytes: integerOption(options.maxBytes, DEFAULTS.maxBytes, 200, 5000000),
    maxFieldsPerApi: integerOption(options.maxFieldsPerApi, DEFAULTS.maxFieldsPerApi, 1, 2000),
    maxParamsPerApi: integerOption(options.maxParamsPerApi, DEFAULTS.maxParamsPerApi, 1, 500),
    maxReads: integerOption(options.maxReads, DEFAULTS.maxReads, 1, 5000),
    maxBindings: integerOption(options.maxBindings, DEFAULTS.maxBindings, 1, 5000),
    maxAllowedFields: integerOption(options.maxAllowedFields, DEFAULTS.maxAllowedFields, 1, 5000),
    maxArrayLength: integerOption(options.maxArrayLength, DEFAULTS.maxArrayLength, 1, 100000),
    maxDefinitionNodes: integerOption(options.maxDefinitionNodes, DEFAULTS.maxDefinitionNodes, 1, 1000000),
    maxDefinitionDepth: integerOption(options.maxDefinitionDepth, DEFAULTS.maxDefinitionDepth, 1, 64),
    maxDefinitionBytes: integerOption(options.maxDefinitionBytes, DEFAULTS.maxDefinitionBytes, 1024, 50000000),
    enforcedLimits: normalizeEnforcedLimits(options.enforcedLimits),
    now: options.now || Date.now,
    deadlineClock: options.deadlineClock || Date.now
  };
}

function assertRepository(repository) {
  assertPlainObject(repository, CATALOG_CODES.CATALOG_CONFIG_INVALID, "Catalog configuration is invalid");
  for (const method of ["getConsumer", "getCredential", "listBindings", "getApi", "getActiveRelease"]) {
    if (typeof repository[method] !== "function") configFail();
  }
}

function parsePathParams(path) {
  const names = new Set();
  for (const segment of String(path).split("/")) {
    if (segment === "") continue;
    const braces = PATH_PARAM_REGEX.exec(segment);
    if (braces) {
      names.add(braces[1]);
      continue;
    }
    if (segment.startsWith(":")) names.add(segment.slice(1));
  }
  return names;
}

// The runtime accepts both `:name` and `{name}`; OpenAPI only accepts `{name}`,
// so the document normalises to the brace form without changing the route.
function normalizeOpenApiPath(path) {
  return String(path)
    .split("/")
    .map((segment) => {
      const colon = COLON_SEGMENT_REGEX.exec(segment);
      return colon ? `{${colon[1]}}` : segment;
    })
    .join("/");
}

function parseTimestamp(value) {
  if (typeof value !== "string" || value === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeReference(reference, label) {
  if (typeof reference === "string" && reference.length > 0) return reference;
  if (isPlainObject(reference) && typeof reference.id === "string" && reference.id.length > 0) return reference.id;
  fail(CATALOG_CODES.CATALOG_INVALID_INPUT, `A ${label} reference is required`);
}

function effectiveLimits(apiMeta, enforced) {
  const declared = isPlainObject(apiMeta.limits) ? apiMeta.limits : {};
  const declaredTimeout = Number(declared.timeoutMs);
  const declaredRows = Number(declared.maxRows);
  const timeout = Number.isFinite(declaredTimeout) && declaredTimeout > 0 ? declaredTimeout : enforced.defaultTimeoutMs;
  const rows = Number.isFinite(declaredRows) && declaredRows > 0 ? declaredRows : enforced.defaultMaxRows;
  return {
    timeoutMs: Math.min(timeout, enforced.maxTimeoutMs),
    maxRows: Math.min(rows, enforced.maxMaxRows)
  };
}

function createCatalogService(repository, options = {}) {
  const config = normalizeOptions(options);
  assertRepository(repository);

  function nowMs() {
    let value;
    try {
      value = config.now();
    } catch (err) {
      configFail();
    }
    if (typeof value !== "number" || !Number.isFinite(value)) configFail();
    return value;
  }

  function deadlineNow() {
    const value = config.deadlineClock();
    if (typeof value !== "number" || !Number.isFinite(value)) configFail();
    return value;
  }

  // One flow budget per public call: a single deadline covers every read plus
  // document construction and serialization, and the read count is bounded.
  function createFlow() {
    const deadlineAt = deadlineNow() + config.deadlineMs;
    let reads = 0;
    const remaining = () => deadlineAt - deadlineNow();
    const assertWithinDeadline = () => {
      if (remaining() <= 0) fail(CATALOG_CODES.CATALOG_TIMEOUT, "Catalog read deadline exceeded");
    };
    return {
      assertWithinDeadline,
      tryNow() {
        assertWithinDeadline();
        return nowMs();
      },
      async read(operation) {
        reads += 1;
        if (reads > config.maxReads) limitFail();
        const budget = remaining();
        if (budget <= 0) fail(CATALOG_CODES.CATALOG_TIMEOUT, "Catalog read deadline exceeded");
        let timer = null;
        try {
          return await Promise.race([
            Promise.resolve().then(operation),
            new Promise((resolve, reject) => {
              timer = setTimeout(
                () => reject(new CatalogError(CATALOG_CODES.CATALOG_TIMEOUT, "Catalog read deadline exceeded")),
                budget
              );
            })
          ]);
        } catch (err) {
          if (err instanceof CatalogError) throw err;
          throw readFailed();
        } finally {
          if (timer) clearTimeout(timer);
          assertWithinDeadline();
        }
      }
    };
  }

  function enforceBytes(value) {
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > config.maxBytes) limitFail();
  }

  function allowedFieldsOf(record) {
    const descriptor = Object.getOwnPropertyDescriptor(record, "allowedFields");
    if (!descriptor) return [];
    if (descriptor.get || descriptor.set) return null;
    const raw = descriptor.value;
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) return null;
    const snapshot = takeSnapshot(raw, {
      maxDepth: 2,
      maxNodes: config.maxAllowedFields + 1,
      maxBytes: config.maxDefinitionBytes,
      maxArray: config.maxAllowedFields,
      maxString: 256
    });
    if (!snapshot.ok) {
      if (snapshot.reason === REASON.LIMIT) limitFail();
      return null;
    }
    for (const field of snapshot.value) {
      if (typeof field !== "string" || field.length === 0) return null;
    }
    return snapshot.value;
  }

  function usableBinding(record, { consumerId, environment, now }) {
    const binding = safeReadFields(record, BINDING_FIELDS);
    if (!binding) return null;
    if (typeof binding.id !== "string" || binding.id.length === 0) return null;
    if (binding.consumerId !== consumerId) return null;
    if (typeof binding.apiId !== "string" || !API_ID_REGEX.test(binding.apiId)) return null;
    if (binding.environment !== environment) return null;
    if (binding.status !== undefined && binding.status !== "active") return null;
    if (binding.revokedAt) return null;
    if (binding.expiresAt) {
      const expiresAt = parseTimestamp(binding.expiresAt);
      if (expiresAt === null || expiresAt <= now) return null;
    }
    const allowedFields = allowedFieldsOf(record);
    if (allowedFields === null) return null;
    return { ...binding, allowedFields };
  }

  // The trusted resolver, when injected, is used for both the build and the
  // final check, and must return the binding for the requested apiId.
  async function resolveBindingFor(flow, { consumerId, apiId, environment, now, snapshot }) {
    if (typeof repository.resolveBinding === "function") {
      const resolved = await flow.read(() => repository.resolveBinding({ consumerId, apiId, environment }));
      const binding = usableBinding(resolved, { consumerId, environment, now });
      if (!binding || binding.apiId !== apiId) return null;
      return binding;
    }
    return snapshot.get(apiId) || null;
  }

  function assertConsumerUsable(consumer) {
    if (!consumer) unauthorized();
    if (consumer.status !== undefined && consumer.status !== "active") unauthorized();
  }

  function assertCredentialUsable(credential, consumerId, credentialId, now) {
    if (!credential || credential.id !== credentialId) unauthorized();
    if (credential.consumerId !== consumerId) unauthorized();
    if (credential.status !== undefined && credential.status !== "active") unauthorized();
    if (credential.revokedAt) unauthorized();
    if (credential.expiresAt) {
      const expiresAt = parseTimestamp(credential.expiresAt);
      if (expiresAt === null || expiresAt <= now) unauthorized();
    }
  }

  function snapshotBindingMap(rows, { consumerId, environment, now }) {
    const map = new Map();
    for (const row of rows) {
      const binding = usableBinding(row, { consumerId, environment, now });
      if (!binding) continue;
      if (!map.has(binding.apiId)) map.set(binding.apiId, binding);
    }
    return map;
  }

  function buildParams(apiMeta, declaredParams) {
    const method = String(apiMeta.method).toUpperCase();
    const pathNames = parsePathParams(apiMeta.path);
    const declared = Array.isArray(declaredParams) ? declaredParams : [];
    if (declared.length > config.maxParamsPerApi) limitFail();
    const params = [];
    for (const param of declared) {
      if (!isPlainObject(param) || typeof param.name !== "string" || !PARAM_NAME_REGEX.test(param.name)) definitionFail();
      if (RESERVED_PARAM_NAMES.has(param.name)) definitionFail();
      if (param.required !== undefined && typeof param.required !== "boolean") definitionFail();
      const declaredSource = typeof param.source === "string" ? param.source.toLowerCase() : null;
      const derived = pathNames.has(param.name) ? "path" : method === "GET" || method === "HEAD" ? "query" : "body";
      if (declaredSource && declaredSource !== derived) definitionFail();
      params.push({
        name: param.name,
        type: typeof param.type === "string" ? param.type : null,
        required: param.required === true,
        source: derived,
        description: optionalText(param.description, { max: 200 }),
        enum: param.enum,
        min: param.min,
        max: param.max,
        maxLength: param.maxLength,
        pattern: param.pattern
      });
    }
    for (const name of pathNames) {
      if (!params.some((param) => param.name === name)) definitionFail();
    }
    return params;
  }

  function buildEntry({ apiId, releaseFields, binding, environment }) {
    // The whole definition is snapshotted first, so no getter at any depth runs.
    const definition = snapshotOrFail(releaseFields.definition, config);
    const apiMeta = definition.api;
    if (!isPlainObject(apiMeta)) definitionFail();
    const method = typeof apiMeta.method === "string" ? apiMeta.method.trim().toUpperCase() : "";
    if (!SUPPORTED_METHODS.has(method)) definitionFail();
    const declaredPath = typeof apiMeta.path === "string" ? apiMeta.path : "";
    if (!declaredPath.startsWith("/") || declaredPath.length > 512) definitionFail();
    const path = normalizeOpenApiPath(declaredPath);
    const params = buildParams(apiMeta, definition.params);

    const fields = Array.isArray(definition.fields) ? definition.fields : [];
    if (fields.length > config.maxArrayLength) limitFail();
    const exposed = fields.filter(
      (field) => isPlainObject(field) && typeof field.name === "string" && field.permission !== "Denied"
    );
    // Exactly the runtime intersection: an empty allowlist grants nothing.
    const allowed = new Set(binding.allowedFields);
    const authorized = exposed.filter((field) => allowed.has(field.name));
    if (authorized.length > config.maxFieldsPerApi) limitFail();

    return {
      apiId,
      toolName: toolNameForApi(apiId),
      name: typeof apiMeta.name === "string" && apiMeta.name.length > 0 ? apiMeta.name.slice(0, 200) : apiId,
      description: optionalText(apiMeta.description, { max: 500 }),
      method,
      path,
      releaseNo: releaseFields.releaseNo,
      definitionHash: typeof releaseFields.definitionHash === "string" ? releaseFields.definitionHash : null,
      environment,
      bindingId: binding.id,
      fields: authorized.map((field) => ({
        name: field.name,
        type: typeof field.type === "string" ? field.type : null,
        sensitive: field.sensitive === true,
        description: optionalText(field.description, { max: 200 })
      })),
      omittedFieldCount: exposed.length - authorized.length,
      params,
      limits: effectiveLimits(apiMeta, config.enforcedLimits),
      freshness: "unknown"
    };
  }

  function validateRelease(releaseRecord, apiId, environment) {
    const fields = safeReadFields(releaseRecord, ["apiId", "releaseNo", "environment", "definitionHash", "definition"]);
    if (!fields || !isPlainObject(fields.definition)) definitionFail();
    if (fields.apiId !== undefined && fields.apiId !== apiId) definitionFail();
    if (!Number.isInteger(fields.releaseNo) || fields.releaseNo < 1) definitionFail();
    if (fields.environment !== undefined && fields.environment !== environment) definitionFail();
    return fields;
  }

  async function collect(flow, { consumerRef, credentialRef, environment }) {
    if (!ENVIRONMENTS.includes(environment)) {
      fail(CATALOG_CODES.CATALOG_INVALID_INPUT, "environment must be one of dev, test, prod");
    }
    const consumerId = normalizeReference(consumerRef, "consumer");
    const credentialId = normalizeReference(credentialRef, "credential");

    const consumer = safeReadFields(await flow.read(() => repository.getConsumer(consumerId)), CONSUMER_FIELDS);
    if (!consumer || consumer.id !== consumerId) unauthorized();
    assertConsumerUsable(consumer);
    const credential = safeReadFields(await flow.read(() => repository.getCredential(credentialId)), CREDENTIAL_FIELDS);
    assertCredentialUsable(credential, consumerId, credentialId, flow.tryNow());
    const timestamp = flow.tryNow();

    const rows = await flow.read(() => repository.listBindings({ consumerId, environment }));
    if (!Array.isArray(rows)) throw readFailed();
    if (rows.length > config.maxBindings) limitFail();
    const snapshot = snapshotBindingMap(rows, { consumerId, environment, now: timestamp });

    const apiIds = [...snapshot.keys()].sort();
    const truncated = apiIds.length > config.maxApis;
    const selected = truncated ? apiIds.slice(0, config.maxApis) : apiIds;
    const entries = [];
    for (const apiId of selected) {
      const binding = await resolveBindingFor(flow, { consumerId, apiId, environment, now: timestamp, snapshot });
      if (!binding) continue;
      const api = await flow.read(() => repository.getApi(apiId));
      if (!isPlainObject(api)) continue;
      const releaseRecord = await flow.read(() => repository.getActiveRelease(apiId));
      if (!isPlainObject(releaseRecord)) continue;
      entries.push(buildEntry({ apiId, releaseFields: validateRelease(releaseRecord, apiId, environment), binding, environment }));
    }

    // Final authorization snapshot. The last awaits are the binding,
    // consumer, and credential re-reads; after them only synchronous checks
    // run, using the post-await logical time, so an expiry during the last read
    // is still caught without an unbounded re-read loop.
    const finalRows = await flow.read(() => repository.listBindings({ consumerId, environment }));
    if (!Array.isArray(finalRows)) throw readFailed();
    if (finalRows.length > config.maxBindings) limitFail();
    const finalTimestamp = flow.tryNow();
    const finalSnapshot = snapshotBindingMap(finalRows, { consumerId, environment, now: finalTimestamp });
    const finalBindings = new Map();
    for (const entry of entries) {
      const binding = await resolveBindingFor(flow, {
        consumerId,
        apiId: entry.apiId,
        environment,
        now: finalTimestamp,
        snapshot: finalSnapshot
      });
      finalBindings.set(entry.apiId, binding);
    }
    const finalConsumer = safeReadFields(await flow.read(() => repository.getConsumer(consumerId)), CONSUMER_FIELDS);
    const finalCredential = safeReadFields(await flow.read(() => repository.getCredential(credentialId)), CREDENTIAL_FIELDS);
    const finalNow = flow.tryNow();

    if (!finalConsumer || finalConsumer.id !== consumerId) unauthorized();
    assertConsumerUsable(finalConsumer);
    assertCredentialUsable(finalCredential, consumerId, credentialId, finalNow);
    for (const entry of entries) {
      const current = finalBindings.get(entry.apiId);
      if (!current || current.id !== entry.bindingId) unauthorized();
      if (current.revokedAt) unauthorized();
      if (current.expiresAt) {
        const expiresAt = parseTimestamp(current.expiresAt);
        if (expiresAt === null || expiresAt <= finalNow) unauthorized();
      }
      const allowed = new Set(current.allowedFields);
      if (entry.fields.some((field) => !allowed.has(field.name))) unauthorized();
    }
    flow.assertWithinDeadline();

    return { entries, truncated };
  }

  function catalogResult({ environment, entries, truncated }) {
    const result = {
      environment,
      generatedAt: new Date(nowMs()).toISOString(),
      freshness: {
        status: "unknown",
        reason: "The catalog reflects live repository state; no business freshness interval is defined."
      },
      entries,
      truncated,
      limits: {
        deadlineMs: config.deadlineMs,
        maxApis: config.maxApis,
        maxBytes: config.maxBytes,
        maxFieldsPerApi: config.maxFieldsPerApi
      }
    };
    enforceBytes(result);
    return result;
  }

  function buildDocumentFor(flow, collected, environment) {
    const document = buildDocument({
      info: config.info,
      servers: config.servers,
      entries: collected.entries,
      environment,
      generatedAt: new Date(nowMs()).toISOString(),
      truncated: collected.truncated
    });
    enforceBytes(document);
    flow.assertWithinDeadline();
    return document;
  }

  const service = {
    async listCatalog({ consumer, credential, environment } = {}) {
      const flow = createFlow();
      const collected = await collect(flow, { consumerRef: consumer, credentialRef: credential, environment });
      const result = catalogResult({ environment, entries: collected.entries, truncated: collected.truncated });
      flow.assertWithinDeadline();
      return result;
    },

    async getDocument({ consumer, credential, environment } = {}) {
      const flow = createFlow();
      const collected = await collect(flow, { consumerRef: consumer, credentialRef: credential, environment });
      return buildDocumentFor(flow, collected, environment);
    },

    async renderDocument({ consumer, credential, environment } = {}) {
      const flow = createFlow();
      const collected = await collect(flow, { consumerRef: consumer, credentialRef: credential, environment });
      const document = buildDocumentFor(flow, collected, environment);
      const text = JSON.stringify(document, null, 2);
      flow.assertWithinDeadline();
      return text;
    },

    async getEntry({ consumer, credential, environment, apiId } = {}) {
      const flow = createFlow();
      const collected = await collect(flow, { consumerRef: consumer, credentialRef: credential, environment });
      const entry = collected.entries.find((candidate) => candidate.apiId === apiId);
      if (!entry) fail(CATALOG_CODES.CATALOG_NOT_FOUND, "API is not available for this consumer");
      enforceBytes(entry);
      flow.assertWithinDeadline();
      return entry;
    }
  };
  return Object.freeze(service);
}

module.exports = {
  CATALOG_CODES,
  CatalogError,
  ENVIRONMENTS,
  createCatalogService,
  toolNameForApi,
  apiIdForToolName
};
