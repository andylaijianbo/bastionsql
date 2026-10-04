const fs = require("node:fs");
const yaml = require("yaml");
const { CODES, KernelError } = require("../kernel/errors");

const VALID_TOP_KEYS = new Set([
  "listen",
  "store",
  "secrets",
  "cors",
  "limits",
  "retention",
  "allowedHosts",
  "environment",
  "behindTls",
  "trustProxy"
]);

const VALID_LISTEN_KEYS = new Set(["host", "port", "tls", "allowInsecureHttp"]);
const VALID_STORE_KEYS = new Set(["type", "path"]);
const VALID_SECRETS_KEYS = new Set(["secretKeyEnv", "paramHashKeyEnv", "secretKey", "paramHashKey"]);
const VALID_CORS_KEYS = new Set(["enabled", "allowedOrigins"]);
const VALID_LIMITS_KEYS = new Set(["defaultMaxRows", "maxMaxRows", "defaultTimeoutMs", "maxTimeoutMs", "defaultRateLimitPerMin"]);
const VALID_RETENTION_KEYS = new Set(["invocationsDays", "auditEventsDays"]);

function validateSubKeys(obj, validKeys, sectionName) {
  if (!obj || typeof obj !== "object") return;
  for (const key of Object.keys(obj)) {
    if (!validKeys.has(key)) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        `Unknown configuration key in '${sectionName}': '${key}'`
      );
    }
  }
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

  // Schema Validation (unknown keys rejection)
  for (const key of Object.keys(raw)) {
    if (!VALID_TOP_KEYS.has(key)) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Unknown configuration key: '${key}'`);
    }
  }

  validateSubKeys(raw.listen, VALID_LISTEN_KEYS, "listen");
  validateSubKeys(raw.store, VALID_STORE_KEYS, "store");
  validateSubKeys(raw.secrets, VALID_SECRETS_KEYS, "secrets");
  validateSubKeys(raw.cors, VALID_CORS_KEYS, "cors");
  validateSubKeys(raw.limits, VALID_LIMITS_KEYS, "limits");
  validateSubKeys(raw.retention, VALID_RETENTION_KEYS, "retention");

  const config = {
    environment: raw.environment || env.DATAAPI_ENV || "prod",
    listen: {
      host: raw.listen?.host || "127.0.0.1",
      port: raw.listen?.port ? Number(raw.listen.port) : 4174,
      allowInsecureHttp: Boolean(raw.listen?.allowInsecureHttp),
      tls: raw.listen?.tls || null
    },
    store: {
      type: raw.store?.type || "sqlite",
      path: raw.store?.path || "dataapi.sqlite"
    },
    secrets: {
      secretKeyEnv: raw.secrets?.secretKeyEnv || "DATAAPI_SECRET_KEY",
      paramHashKeyEnv: raw.secrets?.paramHashKeyEnv || "DATAAPI_PARAM_HASH_KEY"
    },
    cors: {
      enabled: Boolean(raw.cors?.enabled),
      allowedOrigins: Array.isArray(raw.cors?.allowedOrigins) ? raw.cors.allowedOrigins : []
    },
    limits: {
      defaultMaxRows: raw.limits?.defaultMaxRows ? Number(raw.limits.defaultMaxRows) : 100,
      maxMaxRows: raw.limits?.maxMaxRows ? Number(raw.limits.maxMaxRows) : 1000,
      defaultTimeoutMs: raw.limits?.defaultTimeoutMs ? Number(raw.limits.defaultTimeoutMs) : 3000,
      maxTimeoutMs: raw.limits?.maxTimeoutMs ? Number(raw.limits.maxTimeoutMs) : 5000,
      defaultRateLimitPerMin: raw.limits?.defaultRateLimitPerMin ? Number(raw.limits.defaultRateLimitPerMin) : 100
    },
    retention: {
      invocationsDays: raw.retention?.invocationsDays ? Number(raw.retention.invocationsDays) : 90,
      auditEventsDays: raw.retention?.auditEventsDays ? Number(raw.retention.auditEventsDays) : 180
    },
    allowedHosts: Array.isArray(raw.allowedHosts) ? raw.allowedHosts : [],
    behindTls: Boolean(raw.behindTls),
    trustProxy: Boolean(raw.trustProxy)
  };

  return { config, source };
}

module.exports = { loadServerConfig };
