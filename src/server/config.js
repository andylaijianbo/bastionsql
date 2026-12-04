const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const yaml = require("yaml");
const { CODES, KernelError } = require("../kernel/errors");

const VALID_TOP_KEYS = new Set([
  "listen",
  "store",
  "secrets",
  "cors",
  "limits",
  "retention",
  "cluster",
  "allowedHosts",
  "environment",
  "behindTls",
  "trustProxy",
  // Peers that may assert X-Forwarded-For / X-Forwarded-Proto. An IP or CIDR
  // list is configuration, not a request header the caller can widen.
  "trustedProxies",
  // Identity and session sections are validated by the identity runtime itself
  // (src/server/auth/runtime.js), which owns the provider and role-map schemas.
  // They are carried through unchanged so a strict top-level key check still
  // rejects a genuinely unknown section.
  "identity",
  "session"
  ,
  "credentials"
  ,
  "serviceTokens"
  ,
  "localAccounts"
  ,
  "tracing"
  ,
  "notifications"
  ,
  "governance",
  "role"
]);

const VALID_SERVER_ROLES = new Set(["all", "control", "data"]);

const VALID_LISTEN_KEYS = new Set(["host", "port", "tls", "allowInsecureHttp"]);
const VALID_STORE_KEYS = new Set([
  "type",
  "path",
  "urlEnv",
  "schema",
  "max",
  "connectTimeoutMs",
  "queryTimeoutMs",
  "idleInTransactionTimeoutMs",
  "closeTimeoutMs"
]);

// A store key only applies to the store type it configures. Passing a SQLite
// path to a PostgreSQL store (or a pool budget to the in-memory store) is a
// configuration error, never a silently ignored value.
const STORE_TYPES = new Set(["postgres", "sqlite", "memory"]);
const STORE_KEY_APPLICABILITY = {
  postgres: new Set([
    "type",
    "urlEnv",
    "schema",
    "max",
    "connectTimeoutMs",
    "queryTimeoutMs",
    "idleInTransactionTimeoutMs",
    "closeTimeoutMs"
  ]),
  sqlite: new Set(["type", "path"]),
  memory: new Set(["type"])
};

// Mirror the PostgreSQL store's own bounds so an out-of-range value is rejected
// during pure configuration parsing instead of surfacing as a late failure.
const STORE_BUDGET_BOUNDS = {
  max: { min: 1, max: 100 },
  connectTimeoutMs: { min: 1, max: 3600000 },
  queryTimeoutMs: { min: 1, max: 3600000 },
  idleInTransactionTimeoutMs: { min: 1, max: 3600000 },
  closeTimeoutMs: { min: 1, max: 3600000 }
};
const VALID_SECRETS_KEYS = new Set(["secretKeyEnv", "paramHashKeyEnv", "keyRing"]);
const VALID_KEY_RING_KEYS = new Set(["activeVersion", "legacyVersion", "keys", "source", "file"]);
const KEY_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
// A source name is a configuration token, not a path or an env reference. It is
// deliberately permissive so an adapter's own name can be written here; an
// unregistered name then fails at startup with the list of known sources.
const KEY_SOURCE_PATTERN = /^[a-z][a-z0-9._-]{0,31}$/;
const VALID_CORS_KEYS = new Set(["enabled", "allowedOrigins"]);
const VALID_LIMITS_KEYS = new Set([
  "defaultMaxRows",
  "maxMaxRows",
  "defaultTimeoutMs",
  "maxTimeoutMs",
  "defaultRateLimitPerMin"
  ,
  "authFailureLimitPerMin",
  "authFailureMaxBuckets"
]);
const VALID_RETENTION_KEYS = new Set(["invocationsDays", "auditEventsDays"]);
const VALID_CREDENTIAL_KEYS = new Set(["defaultTtlDays", "maxTtlDays"]);
const VALID_SERVICE_TOKEN_KEYS = new Set([
  "allowPersonTokens",
  "personTokenDeadline",
  "personTokenMaxTtlDays",
  "serviceTokenMaxTtlDays"
]);
// A local account is one this server owns outright (bootstrapped or created
// through /manage/accounts), as opposed to an account provisioned just-in-time
// from an IdP. Static person tokens are its only credential, so the policy is
// enforced on that path.
// Trace export is optional: `none` is the default and the only adapter the
// server ships, and a deployment that has a collector registers its own.
const VALID_TRACING_KEYS = new Set(["adapter"]);

const VALID_LOCAL_ACCOUNT_KEYS = new Set(["enabled", "emergencyAdminOnly", "emergencyAdminIds"]);
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VALID_NOTIFICATION_KEYS = new Set([
  "enabled",
  "channels",
  "reminderChannel",
  "approvalSlaHours",
  "credentialExpiryWarnDays",
  "credentialUnusedWarnDays",
  "maxAttempts",
  "dispatchIntervalMs",
  "batchLimit"
]);
const VALID_NOTIFICATION_CHANNEL_KEYS = new Set(["type", "url", "from", "to", "subjectPrefix"]);
// Versioned approval policy (review-06 §2). The value is a filesystem path to a
// strict YAML policy document; the governance module owns that document's
// schema. An unknown key here is a configuration error, not a silent ignore.
const VALID_GOVERNANCE_KEYS = new Set(["approvalPolicyFile"]);
// Notification channels this deployment implements. Email is included but
// requires an injected SMTP transport at runtime, so an unconfigured transport
// refuses at startup rather than pretending to deliver.
const SUPPORTED_NOTIFICATION_CHANNEL_TYPES = new Set(["webhook", "feishu-bot", "wecom-bot", "email"]);
const VALID_TLS_KEYS = new Set(["cert", "key", "ca", "passphrase"]);

// Identity and session are validated here as well as by the runtime (R207-11):
// an unknown key, a bad type or an out-of-range value must fail startup instead
// of being silently carried through to the provider construction.
const VALID_IDENTITY_KEYS = new Set([
  "providers",
  "roleMap",
  "syncIntervalMs",
  "unknownStatusGraceMs",
  "linkSecretEnv",
  "deviceRequestTtlMs",
  "devicePollIntervalMs",
  "oauthStateTtlMs",
  "oauthCodeTtlMs",
  "allowPlatformAdmin",
  "allowInsecureProviderAddress"
]);
const VALID_SESSION_KEYS = new Set([
  "idleTtlMs",
  "absoluteTtlMs",
  "cookieName",
  "secure",
  "allowInsecureLoopback",
  "devLoopbackHosts",
  "allowedOrigins",
  "sameSite",
  "signingKey"
]);
const VALID_PROVIDER_TYPES = new Set(["ldap", "feishu", "wecom"]);
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Shared PostgreSQL coordination (ADR-0027). Every value is strictly bounded
// and validated before any pool, timer or HTTP listener is created.
const VALID_CLUSTER_KEYS = new Set([
  "poolMax",
  "connectTimeoutMs",
  "statementTimeoutMs",
  "lockTimeoutMs",
  "closeTimeoutMs",
  "maxConcurrentJobs",
  "retentionIntervalMs",
  "healthIntervalMs",
  "janitorIntervalMs",
  "healthBatchSize",
  "healthConcurrency",
  "healthDeadlineMs",
  "jobDeadlineMs"
]);

const CLUSTER_BOUNDS = {
  poolMax: { min: 1, max: 100 },
  connectTimeoutMs: { min: 1, max: 600000 },
  statementTimeoutMs: { min: 1, max: 600000 },
  lockTimeoutMs: { min: 1, max: 600000 },
  closeTimeoutMs: { min: 1, max: 600000 },
  maxConcurrentJobs: { min: 1, max: 64 },
  retentionIntervalMs: { min: 0, max: 604800000 },
  healthIntervalMs: { min: 0, max: 604800000 },
  janitorIntervalMs: { min: 0, max: 604800000 },
  healthBatchSize: { min: 1, max: 1000 },
  healthConcurrency: { min: 1, max: 16 },
  healthDeadlineMs: { min: 1, max: 600000 },
  jobDeadlineMs: { min: 1000, max: 600000 }
};

// Environment references are variable *names*, never values. A URL or password
// pasted into one of these fields must fail without the input being echoed
// anywhere (validation, error message, startup log).
const ENV_REF_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ENV_REF_NAME_LENGTH = 128;

const DEFAULTS = {
  environment: "prod",
  role: "all",
  listen: { host: "127.0.0.1", port: 4174, allowInsecureHttp: false, tls: null },
  store: { type: "postgres", path: "dataapi.sqlite", urlEnv: "DATAAPI_STORE_PG_URL" },
  secrets: { secretKeyEnv: "DATAAPI_SECRET_KEY", paramHashKeyEnv: "DATAAPI_PARAM_HASH_KEY" },
  cors: { enabled: false, allowedOrigins: [] },
  limits: {
    defaultMaxRows: 100,
    maxMaxRows: 1000,
    defaultTimeoutMs: 3000,
    maxTimeoutMs: 5000,
    defaultRateLimitPerMin: 100,
    authFailureLimitPerMin: 20,
    authFailureMaxBuckets: 1000
  },
  retention: { invocationsDays: 90, auditEventsDays: 180 },
  credentials: { defaultTtlDays: 90, maxTtlDays: 365 },
  serviceTokens: {
    allowPersonTokens: true,
    personTokenMaxTtlDays: 30,
    serviceTokenMaxTtlDays: 365
  },
  // Local (server-owned) person accounts. `enabled` and `emergencyAdminOnly`
  // both default to the permissive, backward-compatible value: an existing
  // deployment that never sets this section keeps exactly today's behaviour.
  // A deployment that has an IdP should set `emergencyAdminOnly: true` and, once
  // every person reaches the server through the IdP, `enabled: false`.
  localAccounts: {
    enabled: true,
    emergencyAdminOnly: false,
    emergencyAdminIds: ["admin"]
  },
  // Trace export. `none` is a real adapter that exports nothing and says so,
  // never a placeholder that pretends to.
  tracing: { adapter: "none" },
  governance: { approvalPolicyFile: null },
  cluster: {
    poolMax: 4,
    connectTimeoutMs: 5000,
    statementTimeoutMs: 10000,
    lockTimeoutMs: 5000,
    closeTimeoutMs: 5000,
    maxConcurrentJobs: 1,
    retentionIntervalMs: 24 * 60 * 60 * 1000,
    healthIntervalMs: 60000,
    janitorIntervalMs: 300000,
    healthBatchSize: 20,
    healthConcurrency: 2,
    healthDeadlineMs: 30000,
    jobDeadlineMs: 30000
  },
  allowedHosts: [],
  behindTls: false,
  trustProxy: false,
  trustedProxies: []
};

function fail(message) {
  throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, message);
}

function assertPlainObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`Configuration '${name}' must be an object`);
  }
}

function rejectUnknownKeys(obj, validKeys, sectionName) {
  if (obj === undefined) return;
  assertPlainObject(obj, sectionName);
  for (const key of Object.keys(obj)) {
    if (!validKeys.has(key)) {
      fail(`Unknown configuration key in '${sectionName}': '${key}'`);
    }
  }
}

function asNonEmptyString(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    fail(`Configuration '${name}' must be a non-empty string`);
  }
  return value;
}

function asBoolean(value, name) {
  // A quoted YAML boolean such as "false" is a configuration mistake, so it is
  // rejected instead of being coerced.
  if (typeof value !== "boolean") {
    fail(`Configuration '${name}' must be a boolean`);
  }
  return value;
}

function asStringArray(value, name) {
  if (!Array.isArray(value)) {
    fail(`Configuration '${name}' must be an array of strings`);
  }
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") {
      fail(`Configuration '${name}' must contain non-empty strings`);
    }
  }
  return [...value];
}

/**
 * A trusted proxy is an address or CIDR the operator explicitly names. This is
 * the only way a request header can be believed about the client address or
 * whether TLS terminated upstream; a bare `behindTls: true` declaration is not
 * evidence about any particular peer.
 */
function asTrustedProxies(value) {
  if (!Array.isArray(value)) {
    fail("Configuration 'trustedProxies' must be an array of IP addresses or CIDR ranges");
  }
  if (value.length > 64) {
    fail("Configuration 'trustedProxies' must contain at most 64 entries");
  }
  const normalized = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "" || item.length > 128) {
      fail("Configuration 'trustedProxies' must contain non-empty IP addresses or CIDR ranges");
    }
    const entry = item.trim();
    const slash = entry.indexOf("/");
    const address = slash === -1 ? entry : entry.slice(0, slash);
    const family = net.isIP(address);
    if (family === 0) {
      fail(`Configuration 'trustedProxies' contains an invalid address '${address}'`);
    }
    // The HTTP layer normalizes an IPv4-mapped peer (::ffff:10.0.0.1) to its
    // IPv4 form before matching. An entry in the mapped form would therefore
    // never match; require the form that is actually compared.
    if (family === 6 && address.toLowerCase().startsWith("::ffff:")) {
      fail(`Configuration 'trustedProxies' must use the IPv4 form for '${address}'`);
    }
    if (slash !== -1) {
      const prefixText = entry.slice(slash + 1);
      if (!/^\d{1,3}$/.test(prefixText)) {
        fail(`Configuration 'trustedProxies' contains an invalid prefix in '${entry}'`);
      }
      const prefix = Number(prefixText);
      const maxPrefix = family === 4 ? 32 : 128;
      if (prefix > maxPrefix) {
        fail(`Configuration 'trustedProxies' prefix must be <= ${maxPrefix} in '${entry}'`);
      }
      normalized.push(`${address}/${prefix}`);
    } else {
      normalized.push(address);
    }
  }
  return normalized;
}

function asInteger(value, name, { min, max }) {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    fail(`Configuration '${name}' must be an integer`);
  }
  if (min !== undefined && value < min) {
    fail(`Configuration '${name}' must be >= ${min}`);
  }
  if (max !== undefined && value > max) {
    fail(`Configuration '${name}' must be <= ${max}`);
  }
  return value;
}

function asNonNegativeNumber(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail(`Configuration '${name}' must be a finite number >= 0`);
  }
  return value;
}

// Validates an environment *reference*. The rejected value is deliberately not
// included in the message: a URL or password pasted into one of these fields
// must never reach an error, a log or a response.
function assertEnvRefName(value, name) {
  const ref = asNonEmptyString(value, name);
  if (ref.length > MAX_ENV_REF_NAME_LENGTH || !ENV_REF_NAME_PATTERN.test(ref)) {
    fail(
      `Configuration '${name}' must be an environment variable name ` +
        "(start with a letter or underscore, then letters, digits or underscores; max " +
        `${MAX_ENV_REF_NAME_LENGTH} characters)`
    );
  }
  return ref;
}

function asTls(value) {
  assertPlainObject(value, "listen.tls");
  for (const key of Object.keys(value)) {
    if (!VALID_TLS_KEYS.has(key)) {
      fail(`Unknown configuration key in 'listen.tls': '${key}'`);
    }
  }
  if (typeof value.cert !== "string" || value.cert.trim() === "") {
    fail("Configuration 'listen.tls.cert' must be a non-empty file path");
  }
  if (typeof value.key !== "string" || value.key.trim() === "") {
    fail("Configuration 'listen.tls.key' must be a non-empty file path");
  }
  const tls = { cert: value.cert, key: value.key };
  if (value.ca !== undefined) tls.ca = asNonEmptyString(value.ca, "listen.tls.ca");
  if (value.passphrase !== undefined) tls.passphrase = asNonEmptyString(value.passphrase, "listen.tls.passphrase");
  return tls;
}

function normalizeServerRole(value, name = "role") {
  if (value === undefined) return DEFAULTS.role;
  const role = asNonEmptyString(value, name);
  if (!VALID_SERVER_ROLES.has(role)) {
    fail(`Configuration '${name}' must be one of: all, control, data`);
  }
  return role;
}

function normalizeServerConfig(raw = {}, env = process.env) {
  if (raw === null || raw === undefined) raw = {};
  assertPlainObject(raw, "configuration");
  for (const key of Object.keys(raw)) {
    if (!VALID_TOP_KEYS.has(key)) {
      fail(`Unknown configuration key: '${key}'`);
    }
  }

  rejectUnknownKeys(raw.listen, VALID_LISTEN_KEYS, "listen");
  rejectUnknownKeys(raw.store, VALID_STORE_KEYS, "store");
  rejectUnknownKeys(raw.secrets, VALID_SECRETS_KEYS, "secrets");
  rejectUnknownKeys(raw.cors, VALID_CORS_KEYS, "cors");
  rejectUnknownKeys(raw.limits, VALID_LIMITS_KEYS, "limits");
  rejectUnknownKeys(raw.retention, VALID_RETENTION_KEYS, "retention");
  rejectUnknownKeys(raw.cluster, VALID_CLUSTER_KEYS, "cluster");

  const listen = raw.listen || {};
  const store = raw.store || {};
  const secrets = raw.secrets || {};
  const cors = raw.cors || {};
  const limits = raw.limits || {};
  const retention = raw.retention || {};
  const cluster = raw.cluster || {};

  const storeType = store.type !== undefined ? asNonEmptyString(store.type, "store.type") : DEFAULTS.store.type;
  if (!STORE_TYPES.has(storeType)) {
    fail("Configuration 'store.type' must be one of: postgres, sqlite, memory");
  }
  const applicableStoreKeys = STORE_KEY_APPLICABILITY[storeType];
  for (const key of Object.keys(store)) {
    if (key === "type") continue;
    if (!applicableStoreKeys.has(key)) {
      fail(`Configuration 'store.${key}' does not apply to store.type '${storeType}'`);
    }
  }

  const normalizedStore = { type: storeType };
  if (storeType === "sqlite") {
    normalizedStore.path = store.path !== undefined ? asNonEmptyString(store.path, "store.path") : DEFAULTS.store.path;
  } else if (storeType === "postgres") {
    // Only the variable *name* lives in configuration. The value is read from
    // the injected environment at store-creation time and never appears here.
    normalizedStore.urlEnv =
      store.urlEnv !== undefined ? assertEnvRefName(store.urlEnv, "store.urlEnv") : DEFAULTS.store.urlEnv;
    if (store.schema !== undefined) {
      normalizedStore.schema = asNonEmptyString(store.schema, "store.schema");
    }
    for (const [key, bounds] of Object.entries(STORE_BUDGET_BOUNDS)) {
      if (store[key] !== undefined) {
        normalizedStore[key] = asInteger(store[key], `store.${key}`, bounds);
      }
    }
  }

  const config = {
    environment:
      raw.environment !== undefined
        ? asNonEmptyString(raw.environment, "environment")
        : env.DATAAPI_ENV || DEFAULTS.environment,
    role: normalizeServerRole(raw.role, "role"),
    listen: {
      host: listen.host !== undefined ? asNonEmptyString(listen.host, "listen.host") : DEFAULTS.listen.host,
      port: listen.port !== undefined ? asInteger(listen.port, "listen.port", { min: 1, max: 65535 }) : DEFAULTS.listen.port,
      allowInsecureHttp:
        listen.allowInsecureHttp !== undefined
          ? asBoolean(listen.allowInsecureHttp, "listen.allowInsecureHttp")
          : DEFAULTS.listen.allowInsecureHttp,
      tls: listen.tls !== undefined && listen.tls !== null ? asTls(listen.tls) : null
    },
    store: normalizedStore,
    secrets: {
      secretKeyEnv:
        secrets.secretKeyEnv !== undefined
          ? assertEnvRefName(secrets.secretKeyEnv, "secrets.secretKeyEnv")
          : DEFAULTS.secrets.secretKeyEnv,
      paramHashKeyEnv:
        secrets.paramHashKeyEnv !== undefined
          ? assertEnvRefName(secrets.paramHashKeyEnv, "secrets.paramHashKeyEnv")
          : DEFAULTS.secrets.paramHashKeyEnv,
      // Optional versioned key ring (ADR-0034, roadmap Phase 5). The source
      // decides where the material comes from: `env` (the default) maps each
      // version to an environment variable NAME, and `file` reads one JSON
      // document. A literal secret pasted into the configuration is still
      // rejected by the same reference validator, and the two origins cannot be
      // mixed, so "which key did this deployment actually use" has one answer.
      keyRing: (() => {
        const keyRing = secrets.keyRing;
        if (keyRing === undefined || keyRing === null) return null;
        if (typeof keyRing !== "object" || Array.isArray(keyRing)) {
          fail("Configuration 'secrets.keyRing' must be an object");
        }
        for (const key of Object.keys(keyRing)) {
          if (!VALID_KEY_RING_KEYS.has(key)) fail(`Unknown key in configuration 'secrets.keyRing': '${key}'`);
        }
        const source =
          keyRing.source === undefined || keyRing.source === null
            ? "env"
            : asNonEmptyString(keyRing.source, "secrets.keyRing.source");
        if (!KEY_SOURCE_PATTERN.test(source)) {
          fail(`Configuration 'secrets.keyRing.source' has an invalid name '${source}'`);
        }
        if (keyRing.file !== undefined && keyRing.file !== null && source !== "file") {
          fail("Configuration 'secrets.keyRing.file' is only read by source 'file'");
        }
        // Which version is active is configuration; where its material comes
        // from is the source. Both sources therefore keep the version fields,
        // and only the material reference differs.
        const activeVersion = asNonEmptyString(keyRing.activeVersion, "secrets.keyRing.activeVersion");
        let legacyVersion = null;
        if (keyRing.legacyVersion !== undefined && keyRing.legacyVersion !== null) {
          legacyVersion = asNonEmptyString(keyRing.legacyVersion, "secrets.keyRing.legacyVersion");
        }
        if (source === "file") {
          if (keyRing.keys !== undefined && keyRing.keys !== null) {
            fail("Configuration 'secrets.keyRing.keys' is a source 'env' setting and must not accompany source 'file'");
          }
          const file = asNonEmptyString(keyRing.file, "secrets.keyRing.file");
          if (!path.isAbsolute(file)) {
            fail("Configuration 'secrets.keyRing.file' must be an absolute path");
          }
          return { source, activeVersion, legacyVersion, keys: null, file };
        }
        if (!keyRing.keys || typeof keyRing.keys !== "object" || Array.isArray(keyRing.keys)) {
          fail("Configuration 'secrets.keyRing.keys' must map a version to an environment variable name");
        }
        const keys = {};
        for (const [version, reference] of Object.entries(keyRing.keys)) {
          if (!KEY_VERSION_PATTERN.test(version)) {
            fail(`Configuration 'secrets.keyRing.keys' has an invalid version '${version}'`);
          }
          keys[version] = assertEnvRefName(reference, `secrets.keyRing.keys.${version}`);
        }
        if (!Object.prototype.hasOwnProperty.call(keys, activeVersion)) {
          fail("Configuration 'secrets.keyRing.activeVersion' must name a configured key version");
        }
        if (legacyVersion !== null && !Object.prototype.hasOwnProperty.call(keys, legacyVersion)) {
          fail("Configuration 'secrets.keyRing.legacyVersion' must name a configured key version");
        }
        return { source, activeVersion, legacyVersion, keys, file: null };
      })()
    },
    cors: {
      enabled: cors.enabled !== undefined ? asBoolean(cors.enabled, "cors.enabled") : DEFAULTS.cors.enabled,
      allowedOrigins:
        cors.allowedOrigins !== undefined
          ? asStringArray(cors.allowedOrigins, "cors.allowedOrigins")
          : [...DEFAULTS.cors.allowedOrigins]
    },
    limits: {
      defaultMaxRows:
        limits.defaultMaxRows !== undefined
          ? asInteger(limits.defaultMaxRows, "limits.defaultMaxRows", { min: 1, max: 1000000 })
          : DEFAULTS.limits.defaultMaxRows,
      maxMaxRows:
        limits.maxMaxRows !== undefined
          ? asInteger(limits.maxMaxRows, "limits.maxMaxRows", { min: 1, max: 1000000 })
          : DEFAULTS.limits.maxMaxRows,
      defaultTimeoutMs:
        limits.defaultTimeoutMs !== undefined
          ? asInteger(limits.defaultTimeoutMs, "limits.defaultTimeoutMs", { min: 1, max: 3600000 })
          : DEFAULTS.limits.defaultTimeoutMs,
      maxTimeoutMs:
        limits.maxTimeoutMs !== undefined
          ? asInteger(limits.maxTimeoutMs, "limits.maxTimeoutMs", { min: 1, max: 3600000 })
          : DEFAULTS.limits.maxTimeoutMs,
      defaultRateLimitPerMin:
        limits.defaultRateLimitPerMin !== undefined
          ? asInteger(limits.defaultRateLimitPerMin, "limits.defaultRateLimitPerMin", { min: 1, max: 1000000 })
          : DEFAULTS.limits.defaultRateLimitPerMin,
      authFailureLimitPerMin:
        limits.authFailureLimitPerMin !== undefined
          ? asInteger(limits.authFailureLimitPerMin, "limits.authFailureLimitPerMin", { min: 1, max: 100000 })
          : DEFAULTS.limits.authFailureLimitPerMin,
      authFailureMaxBuckets:
        limits.authFailureMaxBuckets !== undefined
          ? asInteger(limits.authFailureMaxBuckets, "limits.authFailureMaxBuckets", { min: 1, max: 1000000 })
          : DEFAULTS.limits.authFailureMaxBuckets
    },
    // 0 disables the corresponding purge; it must never be replaced by a
    // default through a falsy `||` fallback.
    retention: {
      invocationsDays:
        retention.invocationsDays !== undefined
          ? asNonNegativeNumber(retention.invocationsDays, "retention.invocationsDays")
          : DEFAULTS.retention.invocationsDays,
      auditEventsDays:
        retention.auditEventsDays !== undefined
          ? asNonNegativeNumber(retention.auditEventsDays, "retention.auditEventsDays")
          : DEFAULTS.retention.auditEventsDays
    },
    cluster: {
      poolMax:
        cluster.poolMax !== undefined
          ? asInteger(cluster.poolMax, "cluster.poolMax", CLUSTER_BOUNDS.poolMax)
          : DEFAULTS.cluster.poolMax,
      connectTimeoutMs:
        cluster.connectTimeoutMs !== undefined
          ? asInteger(cluster.connectTimeoutMs, "cluster.connectTimeoutMs", CLUSTER_BOUNDS.connectTimeoutMs)
          : DEFAULTS.cluster.connectTimeoutMs,
      statementTimeoutMs:
        cluster.statementTimeoutMs !== undefined
          ? asInteger(cluster.statementTimeoutMs, "cluster.statementTimeoutMs", CLUSTER_BOUNDS.statementTimeoutMs)
          : DEFAULTS.cluster.statementTimeoutMs,
      lockTimeoutMs:
        cluster.lockTimeoutMs !== undefined
          ? asInteger(cluster.lockTimeoutMs, "cluster.lockTimeoutMs", CLUSTER_BOUNDS.lockTimeoutMs)
          : DEFAULTS.cluster.lockTimeoutMs,
      closeTimeoutMs:
        cluster.closeTimeoutMs !== undefined
          ? asInteger(cluster.closeTimeoutMs, "cluster.closeTimeoutMs", CLUSTER_BOUNDS.closeTimeoutMs)
          : DEFAULTS.cluster.closeTimeoutMs,
      maxConcurrentJobs:
        cluster.maxConcurrentJobs !== undefined
          ? asInteger(cluster.maxConcurrentJobs, "cluster.maxConcurrentJobs", CLUSTER_BOUNDS.maxConcurrentJobs)
          : DEFAULTS.cluster.maxConcurrentJobs,
      retentionIntervalMs:
        cluster.retentionIntervalMs !== undefined
          ? asInteger(cluster.retentionIntervalMs, "cluster.retentionIntervalMs", CLUSTER_BOUNDS.retentionIntervalMs)
          : DEFAULTS.cluster.retentionIntervalMs,
      healthIntervalMs:
        cluster.healthIntervalMs !== undefined
          ? asInteger(cluster.healthIntervalMs, "cluster.healthIntervalMs", CLUSTER_BOUNDS.healthIntervalMs)
          : DEFAULTS.cluster.healthIntervalMs,
      janitorIntervalMs:
        cluster.janitorIntervalMs !== undefined
          ? asInteger(cluster.janitorIntervalMs, "cluster.janitorIntervalMs", CLUSTER_BOUNDS.janitorIntervalMs)
          : DEFAULTS.cluster.janitorIntervalMs,
      healthBatchSize:
        cluster.healthBatchSize !== undefined
          ? asInteger(cluster.healthBatchSize, "cluster.healthBatchSize", CLUSTER_BOUNDS.healthBatchSize)
          : DEFAULTS.cluster.healthBatchSize,
      healthConcurrency:
        cluster.healthConcurrency !== undefined
          ? asInteger(cluster.healthConcurrency, "cluster.healthConcurrency", CLUSTER_BOUNDS.healthConcurrency)
          : DEFAULTS.cluster.healthConcurrency,
      healthDeadlineMs:
        cluster.healthDeadlineMs !== undefined
          ? asInteger(cluster.healthDeadlineMs, "cluster.healthDeadlineMs", CLUSTER_BOUNDS.healthDeadlineMs)
          : DEFAULTS.cluster.healthDeadlineMs,
      jobDeadlineMs:
        cluster.jobDeadlineMs !== undefined
          ? asInteger(cluster.jobDeadlineMs, "cluster.jobDeadlineMs", CLUSTER_BOUNDS.jobDeadlineMs)
          : DEFAULTS.cluster.jobDeadlineMs
    },
    allowedHosts:
      raw.allowedHosts !== undefined ? asStringArray(raw.allowedHosts, "allowedHosts") : [...DEFAULTS.allowedHosts],
    behindTls: raw.behindTls !== undefined ? asBoolean(raw.behindTls, "behindTls") : DEFAULTS.behindTls,
    trustProxy: raw.trustProxy !== undefined ? asBoolean(raw.trustProxy, "trustProxy") : DEFAULTS.trustProxy,
    trustedProxies:
      raw.trustedProxies !== undefined
        ? asTrustedProxies(raw.trustedProxies)
        : [...DEFAULTS.trustedProxies],
    // Strictly validated here (R207-11) and again by the runtime, so an unknown
    // key, wrong type or out-of-range value is a startup failure.
    identity: (() => {
      const identity = raw.identity === undefined ? {} : raw.identity;
      if (identity === null || typeof identity !== "object" || Array.isArray(identity)) {
        fail("Configuration 'identity' must be an object");
      }
      for (const key of Object.keys(identity)) {
        if (!VALID_IDENTITY_KEYS.has(key)) fail(`Unknown key in configuration 'identity': '${key}'`);
      }
      const providers = identity.providers === undefined ? [] : identity.providers;
      if (!Array.isArray(providers)) {
        fail("Configuration 'identity.providers' must be an array");
      }
      const seenIds = new Set();
      const normalizedProviders = providers.map((entry, index) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          fail(`Configuration 'identity.providers[${index}]' must be an object`);
        }
        const id = asNonEmptyString(entry.id, `identity.providers[${index}].id`);
        if (!PROVIDER_ID_PATTERN.test(id)) {
          fail(`Configuration 'identity.providers[${index}].id' must match ${PROVIDER_ID_PATTERN}`);
        }
        if (seenIds.has(id)) {
          fail(`Configuration 'identity.providers' has a duplicate id '${id}'`);
        }
        seenIds.add(id);
        const type = asNonEmptyString(entry.type, `identity.providers[${index}].type`);
        if (!VALID_PROVIDER_TYPES.has(type)) {
          fail(`Configuration 'identity.providers[${index}].type' must be one of: ${[...VALID_PROVIDER_TYPES].join(", ")}`);
        }
        // A provider secret is either an environment reference or a literal,
        // never both: two sources would make the effective secret ambiguous.
        for (const [envKey, literalKey] of [
          ["bindPasswordEnv", "bindPassword"],
          ["appSecretEnv", "appSecret"],
          ["corpSecretEnv", "corpSecret"]
        ]) {
          if (entry[envKey] !== undefined && entry[literalKey] !== undefined) {
            fail(
              `Configuration 'identity.providers[${index}]' must not set both '${envKey}' and '${literalKey}' for provider '${id}'`
            );
          }
        }
        return { ...entry, id, type };
      });
      const normalized = { ...identity, providers: normalizedProviders };
      for (const key of ["syncIntervalMs", "unknownStatusGraceMs", "deviceRequestTtlMs", "devicePollIntervalMs", "oauthStateTtlMs", "oauthCodeTtlMs"]) {
        if (normalized[key] !== undefined) {
          normalized[key] = asInteger(normalized[key], `identity.${key}`, { min: 1, max: 30 * 24 * 60 * 60 * 1000 });
        }
      }
      for (const key of ["allowPlatformAdmin", "allowInsecureProviderAddress"]) {
        if (normalized[key] !== undefined) {
          normalized[key] = asBoolean(normalized[key], `identity.${key}`);
        }
      }
      if (normalized.linkSecretEnv !== undefined && normalized.linkSecretEnv !== null) {
        normalized.linkSecretEnv = assertEnvRefName(normalized.linkSecretEnv, "identity.linkSecretEnv");
      }
      if (normalized.roleMap !== undefined) {
        assertPlainObject(normalized.roleMap, "identity.roleMap");
      }
      return normalized;
    })(),
    session: (() => {
      const session = raw.session === undefined ? {} : raw.session;
      if (session === null || typeof session !== "object" || Array.isArray(session)) {
        fail("Configuration 'session' must be an object");
      }
      for (const key of Object.keys(session)) {
        if (!VALID_SESSION_KEYS.has(key)) fail(`Unknown key in configuration 'session': '${key}'`);
      }
      const normalized = { ...session };
      for (const key of ["idleTtlMs", "absoluteTtlMs"]) {
        if (normalized[key] !== undefined) {
          normalized[key] = asInteger(normalized[key], `session.${key}`, { min: 1, max: 365 * 24 * 60 * 60 * 1000 });
        }
      }
      if (normalized.idleTtlMs !== undefined && normalized.absoluteTtlMs !== undefined && normalized.idleTtlMs > normalized.absoluteTtlMs) {
        fail("Configuration 'session.idleTtlMs' must not exceed 'session.absoluteTtlMs'");
      }
      for (const key of ["secure", "allowInsecureLoopback"]) {
        if (normalized[key] !== undefined) normalized[key] = asBoolean(normalized[key], `session.${key}`);
      }
      if (normalized.cookieName !== undefined) normalized.cookieName = asNonEmptyString(normalized.cookieName, "session.cookieName");
      if (normalized.sameSite !== undefined) {
        const sameSite = asNonEmptyString(normalized.sameSite, "session.sameSite");
        if (!["Strict", "Lax", "None"].includes(sameSite)) {
          fail("Configuration 'session.sameSite' must be one of: Strict, Lax, None");
        }
        normalized.sameSite = sameSite;
      }
      if (normalized.devLoopbackHosts !== undefined) normalized.devLoopbackHosts = asStringArray(normalized.devLoopbackHosts, "session.devLoopbackHosts");
      if (normalized.allowedOrigins !== undefined) normalized.allowedOrigins = asStringArray(normalized.allowedOrigins, "session.allowedOrigins");
      if (normalized.signingKey !== undefined) {
        const signingKey = asNonEmptyString(normalized.signingKey, "session.signingKey");
        if (signingKey.length < 32) fail("Configuration 'session.signingKey' must be at least 32 characters");
      }
      return normalized;
    })(),
    credentials: (() => {
      const credentials = raw.credentials === undefined ? {} : raw.credentials;
      if (credentials === null || typeof credentials !== "object" || Array.isArray(credentials)) {
        fail("Configuration 'credentials' must be an object");
      }
      for (const key of Object.keys(credentials)) {
        if (!VALID_CREDENTIAL_KEYS.has(key)) fail(`Unknown key in configuration 'credentials': '${key}'`);
      }
      const defaultTtlDays =
        credentials.defaultTtlDays === undefined
          ? DEFAULTS.credentials.defaultTtlDays
          : asInteger(credentials.defaultTtlDays, "credentials.defaultTtlDays", { min: 1, max: 3650 });
      const maxTtlDays =
        credentials.maxTtlDays === undefined
          ? DEFAULTS.credentials.maxTtlDays
          : asInteger(credentials.maxTtlDays, "credentials.maxTtlDays", { min: 1, max: 3650 });
      if (maxTtlDays < defaultTtlDays) {
        fail("Configuration 'credentials.maxTtlDays' must not be smaller than 'credentials.defaultTtlDays'");
      }
      return { defaultTtlDays, maxTtlDays };
    })(),
    // Static author-token policy (review-05 §1). Machine credentials belong to
    // explicitly-typed service accounts; a person only keeps a static token
    // while this bounded migration window is open. Closing it (`allowPersonTokens:
    // false`) or passing `personTokenDeadline` refuses new person tokens.
    serviceTokens: (() => {
      const serviceTokens = raw.serviceTokens === undefined ? {} : raw.serviceTokens;
      if (serviceTokens === null || typeof serviceTokens !== "object" || Array.isArray(serviceTokens)) {
        fail("Configuration 'serviceTokens' must be an object");
      }
      for (const key of Object.keys(serviceTokens)) {
        if (!VALID_SERVICE_TOKEN_KEYS.has(key)) fail(`Unknown key in configuration 'serviceTokens': '${key}'`);
      }
      const allowPersonTokens =
        serviceTokens.allowPersonTokens === undefined
          ? DEFAULTS.serviceTokens.allowPersonTokens
          : asBoolean(serviceTokens.allowPersonTokens, "serviceTokens.allowPersonTokens");
      let personTokenDeadline = null;
      if (serviceTokens.personTokenDeadline !== undefined && serviceTokens.personTokenDeadline !== null) {
        personTokenDeadline = asNonEmptyString(serviceTokens.personTokenDeadline, "serviceTokens.personTokenDeadline");
        if (!Number.isFinite(Date.parse(personTokenDeadline))) {
          fail("Configuration 'serviceTokens.personTokenDeadline' must be a valid ISO-8601 timestamp");
        }
      }
      const personTokenMaxTtlDays =
        serviceTokens.personTokenMaxTtlDays === undefined
          ? DEFAULTS.serviceTokens.personTokenMaxTtlDays
          : asInteger(serviceTokens.personTokenMaxTtlDays, "serviceTokens.personTokenMaxTtlDays", { min: 1, max: 3650 });
      const serviceTokenMaxTtlDays =
        serviceTokens.serviceTokenMaxTtlDays === undefined
          ? DEFAULTS.serviceTokens.serviceTokenMaxTtlDays
          : asInteger(serviceTokens.serviceTokenMaxTtlDays, "serviceTokens.serviceTokenMaxTtlDays", { min: 1, max: 3650 });
      return { allowPersonTokens, personTokenDeadline, personTokenMaxTtlDays, serviceTokenMaxTtlDays };
    })(),
    // Local person accounts (ADR-0028, Phase 3 acceptance): local accounts exist
    // for bootstrap and for the emergency administrator only, and the whole
    // local person path can be switched off once the IdP is the only way in.
    localAccounts: (() => {
      const localAccounts = raw.localAccounts === undefined ? {} : raw.localAccounts;
      if (localAccounts === null || typeof localAccounts !== "object" || Array.isArray(localAccounts)) {
        fail("Configuration 'localAccounts' must be an object");
      }
      for (const key of Object.keys(localAccounts)) {
        if (!VALID_LOCAL_ACCOUNT_KEYS.has(key)) fail(`Unknown key in configuration 'localAccounts': '${key}'`);
      }
      const enabled =
        localAccounts.enabled === undefined
          ? DEFAULTS.localAccounts.enabled
          : asBoolean(localAccounts.enabled, "localAccounts.enabled");
      const emergencyAdminOnly =
        localAccounts.emergencyAdminOnly === undefined
          ? DEFAULTS.localAccounts.emergencyAdminOnly
          : asBoolean(localAccounts.emergencyAdminOnly, "localAccounts.emergencyAdminOnly");
      const emergencyAdminIds =
        localAccounts.emergencyAdminIds === undefined
          ? [...DEFAULTS.localAccounts.emergencyAdminIds]
          : asStringArray(localAccounts.emergencyAdminIds, "localAccounts.emergencyAdminIds").map((id) => id.trim());
      for (const id of emergencyAdminIds) {
        if (!ACCOUNT_ID_PATTERN.test(id)) {
          fail(`Configuration 'localAccounts.emergencyAdminIds' must contain account ids matching ${ACCOUNT_ID_PATTERN}`);
        }
      }
      // `enabled: false` dominates: it closes the local person path outright,
      // and `emergencyAdminOnly` is then simply not reached rather than being a
      // second, contradicting statement about who may log in.
      return { enabled, emergencyAdminOnly, emergencyAdminIds };
    })(),
    // Trace export (ADR-0035). The adapter name is validated here only to the
    // extent that it is a name; whether an adapter is registered under it is
    // decided when the server builds it, where the registry lives.
    tracing: (() => {
      const tracing = raw.tracing === undefined ? {} : raw.tracing;
      if (tracing === null || typeof tracing !== "object" || Array.isArray(tracing)) {
        fail("Configuration 'tracing' must be an object");
      }
      for (const key of Object.keys(tracing)) {
        if (!VALID_TRACING_KEYS.has(key)) fail(`Unknown key in configuration 'tracing': '${key}'`);
      }
      const adapter =
        tracing.adapter === undefined
          ? DEFAULTS.tracing.adapter
          : asNonEmptyString(tracing.adapter, "tracing.adapter");
      if (!/^[a-z][a-z0-9._-]{0,31}$/.test(adapter)) {
        fail("Configuration 'tracing.adapter' must be a lowercase identifier");
      }
      return { adapter };
    })(),
    // Notification outbox (review-06 §3). Disabled by default: with no channel
    // configured nothing is produced and nothing is sent.
    notifications: (() => {
      const notifications = raw.notifications === undefined ? {} : raw.notifications;
      if (notifications === null || typeof notifications !== "object" || Array.isArray(notifications)) {
        fail("Configuration 'notifications' must be an object");
      }
      for (const key of Object.keys(notifications)) {
        if (!VALID_NOTIFICATION_KEYS.has(key)) fail(`Unknown key in configuration 'notifications': '${key}'`);
      }
      const channels = {};
      const rawChannels = notifications.channels === undefined ? {} : notifications.channels;
      if (rawChannels === null || typeof rawChannels !== "object" || Array.isArray(rawChannels)) {
        fail("Configuration 'notifications.channels' must be an object");
      }
      for (const [name, channel] of Object.entries(rawChannels)) {
        if (!KEY_VERSION_PATTERN.test(name)) fail(`Configuration 'notifications.channels' has an invalid name '${name}'`);
        if (!channel || typeof channel !== "object" || Array.isArray(channel)) {
          fail(`Configuration 'notifications.channels.${name}' must be an object`);
        }
        for (const key of Object.keys(channel)) {
          if (!VALID_NOTIFICATION_CHANNEL_KEYS.has(key)) {
            fail(`Unknown key in configuration 'notifications.channels.${name}': '${key}'`);
          }
        }
        const type = asNonEmptyString(channel.type, `notifications.channels.${name}.type`);
        if (!SUPPORTED_NOTIFICATION_CHANNEL_TYPES.has(type)) {
          // An unimplemented channel type is refused at startup instead of
          // silently swallowing the notification.
          fail(
            `Configuration 'notifications.channels.${name}.type' must be one of: ${[...SUPPORTED_NOTIFICATION_CHANNEL_TYPES].join(", ")}`
          );
        }
        if (type === "email") {
          const from = asNonEmptyString(channel.from, `notifications.channels.${name}.from`);
          const to = asStringArray(channel.to, `notifications.channels.${name}.to`);
          const subjectPrefix =
            channel.subjectPrefix === undefined
              ? "[DataAPI Studio]"
              : asNonEmptyString(channel.subjectPrefix, `notifications.channels.${name}.subjectPrefix`);
          channels[name] = { type: "email", from, to, subjectPrefix };
        } else {
          if (channel.from !== undefined || channel.to !== undefined || channel.subjectPrefix !== undefined) {
            fail(`Configuration 'notifications.channels.${name}' has email-only keys but type '${type}'`);
          }
          channels[name] = { type, url: asNonEmptyString(channel.url, `notifications.channels.${name}.url`) };
        }
      }
      const enabled = notifications.enabled !== undefined ? asBoolean(notifications.enabled, "notifications.enabled") : false;
      let reminderChannel = null;
      if (notifications.reminderChannel !== undefined && notifications.reminderChannel !== null) {
        reminderChannel = asNonEmptyString(notifications.reminderChannel, "notifications.reminderChannel");
        if (!Object.prototype.hasOwnProperty.call(channels, reminderChannel)) {
          fail("Configuration 'notifications.reminderChannel' must name a configured channel");
        }
      } else if (Object.keys(channels).length === 1) {
        reminderChannel = Object.keys(channels)[0];
      }
      if (enabled && !reminderChannel) {
        fail("Configuration 'notifications.enabled' requires a reminder channel");
      }
      return {
        enabled,
        channels,
        reminderChannel,
        approvalSlaHours:
          notifications.approvalSlaHours !== undefined
            ? asInteger(notifications.approvalSlaHours, "notifications.approvalSlaHours", { min: 1, max: 8760 })
            : 24,
        credentialExpiryWarnDays:
          notifications.credentialExpiryWarnDays !== undefined
            ? asInteger(notifications.credentialExpiryWarnDays, "notifications.credentialExpiryWarnDays", { min: 1, max: 3650 })
            : 14,
        credentialUnusedWarnDays:
          notifications.credentialUnusedWarnDays !== undefined
            ? asInteger(notifications.credentialUnusedWarnDays, "notifications.credentialUnusedWarnDays", { min: 0, max: 3650 })
            : 0,
        maxAttempts:
          notifications.maxAttempts !== undefined
            ? asInteger(notifications.maxAttempts, "notifications.maxAttempts", { min: 1, max: 50 })
            : 5,
        dispatchIntervalMs:
          notifications.dispatchIntervalMs !== undefined
            ? asInteger(notifications.dispatchIntervalMs, "notifications.dispatchIntervalMs", { min: 1000, max: 86400000 })
            : 300000,
        batchLimit:
          notifications.batchLimit !== undefined
            ? asInteger(notifications.batchLimit, "notifications.batchLimit", { min: 1, max: 200 })
            : 50
      };
    })(),
    // Versioned approval policy (review-06 §2). The default is no policy file,
    // which means the built-in safety rules are used unchanged. When a path is
    // configured the server loads that document at startup and refuses to start
    // on an unknown key, an unknown rule id, or any other schema violation.
    governance: (() => {
      const governance = raw.governance === undefined ? {} : raw.governance;
      if (governance === null || typeof governance !== "object" || Array.isArray(governance)) {
        fail("Configuration 'governance' must be an object");
      }
      for (const key of Object.keys(governance)) {
        if (!VALID_GOVERNANCE_KEYS.has(key)) fail(`Unknown key in configuration 'governance': '${key}'`);
      }
      const approvalPolicyFile =
        governance.approvalPolicyFile === undefined || governance.approvalPolicyFile === null
          ? null
          : asNonEmptyString(governance.approvalPolicyFile, "governance.approvalPolicyFile");
      return { approvalPolicyFile };
    })()
  };

  if (config.limits.defaultMaxRows > config.limits.maxMaxRows) {
    fail("Configuration 'limits.defaultMaxRows' must not exceed 'limits.maxMaxRows'");
  }
  if (config.limits.defaultTimeoutMs > config.limits.maxTimeoutMs) {
    fail("Configuration 'limits.defaultTimeoutMs' must not exceed 'limits.maxTimeoutMs'");
  }
  // Shared coordination runs on the same PostgreSQL server as the store. The
  // jobs must never be able to occupy every coordination connection: at least
  // one connection stays free for limiter decisions and job status reads, and a
  // job that cannot start must be a configuration error rather than a deadlock.
  if (storeType === "postgres") {
    if (config.cluster.poolMax < 2) {
      fail("Configuration 'cluster.poolMax' must be at least 2 for a PostgreSQL store");
    }
    if (config.cluster.maxConcurrentJobs > config.cluster.poolMax - 1) {
      fail(
        "Configuration 'cluster.maxConcurrentJobs' must leave at least one coordination connection free " +
          `(maxConcurrentJobs ${config.cluster.maxConcurrentJobs} with poolMax ${config.cluster.poolMax})`
      );
    }
  }

  return config;
}

function loadServerConfig(filePath = null, env = process.env) {
  let raw = {};
  let source = "default";

  if (filePath) {
    if (!fs.existsSync(filePath)) {
      throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Server configuration file not found: ${filePath}`);
    }
    const content = fs.readFileSync(filePath, "utf8");
    try {
      raw = yaml.parse(content) || {};
      source = "file";
    } catch (parseErr) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Failed to parse YAML configuration: ${parseErr.message}`);
    }
  }

  return { config: normalizeServerConfig(raw, env), source, explicitStore: Boolean(raw && raw.store) };
}

module.exports = { loadServerConfig, normalizeServerConfig, assertEnvRefName, DEFAULTS, VALID_SERVER_ROLES };
