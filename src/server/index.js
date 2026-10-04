const { createMemoryStore, createSqliteStore } = require("./store");
const { createIdentityService } = require("./identity");
const { createPublicationService } = require("./publication");
const { createDataSourceRegistry } = require("./datasource");
const { createExecutionService } = require("./execution");
const { createMcpService } = require("./mcp");
const { createStudioServerApp } = require("./http");
const { loadServerConfig } = require("./config");
const { CODES, KernelError } = require("../kernel/errors");
const { ROLES } = require("../kernel/roles");

function validateServerSecrets(config = null) {
  const isDevInsecure = process.env.DATAAPI_DEV_INSECURE === "1";
  const isTest = process.env.NODE_ENV === "test";
  if (!isDevInsecure && !isTest) {
    const missing = [];
    const secretKeyEnv = config?.secrets?.secretKeyEnv || "DATAAPI_SECRET_KEY";
    const paramHashKeyEnv = config?.secrets?.paramHashKeyEnv || "DATAAPI_PARAM_HASH_KEY";

    if (!process.env[secretKeyEnv]) missing.push(secretKeyEnv);
    if (!process.env[paramHashKeyEnv]) missing.push(paramHashKeyEnv);

    if (missing.length > 0) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        `Production security requirements failed: missing required secret environment variables [${missing.join(", ")}]. Set these variables or run with DATAAPI_DEV_INSECURE=1 for local development.`
      );
    }
  }
}

function createStudioServer(options = {}) {
  let effectiveConfig;
  let configSource = "default";

  if (options.config) {
    effectiveConfig = options.config;
    configSource = options.configSource || "provided";
  } else if (options.configFile) {
    const loaded = loadServerConfig(options.configFile);
    effectiveConfig = loaded.config;
    configSource = loaded.source;
  } else {
    const loaded = loadServerConfig(null);
    effectiveConfig = loaded.config;
    if (options.limits) {
      effectiveConfig.limits = { ...effectiveConfig.limits, ...options.limits };
    }
    if (options.allowedHosts) {
      effectiveConfig.allowedHosts = options.allowedHosts;
    }
    if (options.cors) {
      effectiveConfig.cors = { ...effectiveConfig.cors, ...options.cors };
    }
  }

  validateServerSecrets(effectiveConfig);

  let store = options.store;
  if (!store) {
    const storeConfig = options.storeConfig || effectiveConfig.store;
    const isMemory =
      options.ephemeral ||
      storeConfig?.type === "memory" ||
      (process.env.NODE_ENV === "test" && !options.storeConfig && !options.sqlitePath);
    if (!isMemory && storeConfig?.type === "sqlite") {
      const sqlitePath = storeConfig?.path || options.sqlitePath || "dataapi.sqlite";
      store = createSqliteStore(sqlitePath);
    } else {
      if (process.env.NODE_ENV !== "test" && !options.ephemeral) {
        console.warn("[WARN] Ephemeral memory store in use. Data will be lost on server restart.");
      }
      store = createMemoryStore();
    }
  }

  const identity = options.identity || createIdentityService(store);
  const publication = options.publication || createPublicationService(store, { config: effectiveConfig });
  const datasources =
    options.datasources ||
    createDataSourceRegistry(store, {
      allowedHosts: effectiveConfig.allowedHosts,
      datasourceAdapters: options.datasourceAdapters,
      isDevInsecure: options.isDevInsecure || process.env.DATAAPI_DEV_INSECURE === "1"
    });
  const execution = options.execution || createExecutionService({ store, identity, datasources, config: effectiveConfig });
  const mcp = options.mcp || createMcpService({ store, identity, execution });

  const app = createStudioServerApp({
    store,
    identity,
    publication,
    datasources,
    execution,
    mcp,
    config: effectiveConfig,
    configSource,
    options
  });

  const serverObj = {
    app,
    store,
    identity,
    publication,
    datasources,
    execution,
    mcp,
    config: effectiveConfig,
    async executeRetentionPurge(actor = { id: "system", roles: [ROLES.PLATFORM_ADMIN] }) {
      let purgedInvocations = 0;
      let purgedAudit = 0;
      if (effectiveConfig.retention?.invocationsDays && store.invocations?.purgeOlderThan) {
        purgedInvocations = await store.invocations.purgeOlderThan(effectiveConfig.retention.invocationsDays);
      }
      if (effectiveConfig.retention?.auditEventsDays && store.auditEvents?.purgeOlderThan) {
        purgedAudit = await store.auditEvents.purgeOlderThan(effectiveConfig.retention.auditEventsDays);
      }
      if (purgedInvocations > 0 || purgedAudit > 0) {
        if (store.auditEvents) {
          await store.auditEvents.create({
            actor,
            action: "retention.purge",
            targetType: "system",
            targetId: "retention",
            summary: `Purged ${purgedInvocations} invocations and ${purgedAudit} audit events`
          });
        }
      }
      return { purgedInvocations, purgedAudit, at: new Date().toISOString() };
    },
    listen(port, host) {
      return new Promise((resolve, reject) => {
        const listenHost = host || effectiveConfig.listen?.host || "127.0.0.1";
        const isLoopback = listenHost === "127.0.0.1" || listenHost === "localhost" || listenHost === "::1";
        if (!isLoopback) {
          const hasTls = Boolean(effectiveConfig.listen?.tls);
          const allowInsecure = Boolean(
            options.allowInsecureHttp ||
            effectiveConfig.listen?.allowInsecureHttp ||
            effectiveConfig.behindTls ||
            effectiveConfig.trustProxy
          );
          if (!hasTls && !allowInsecure) {
            return reject(
              new KernelError(
                CODES.SQLAPI_VALIDATION_FAILED,
                `Listening on non-loopback host '${listenHost}' requires TLS or explicit '--allow-insecure-http' / 'behindTls: true'`
              )
            );
          }
        }

        app.listen(port !== undefined ? port : (effectiveConfig.listen?.port || 0), listenHost, () => {
          const addr = app.address();
          const actualPort = typeof addr === "object" ? addr.port : port;
          const url = `http://${listenHost}:${actualPort}`;
          resolve({ port: actualPort, url, close: () => new Promise((r) => app.close(r)) });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        try {
          app.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
  };

  // Run initial retention purge asynchronously
  serverObj.executeRetentionPurge().catch?.(() => {});

  return serverObj;
}

module.exports = {
  createStudioServer,
  validateServerSecrets,
  createMemoryStore,
  createIdentityService,
  createPublicationService,
  createDataSourceRegistry,
  createExecutionService,
  createMcpService
};
