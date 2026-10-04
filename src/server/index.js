const { createMemoryStore, createSqliteStore } = require("./store");
const { createIdentityService } = require("./identity");
const { createPublicationService } = require("./publication");
const { createDataSourceRegistry } = require("./datasource");
const { createExecutionService } = require("./execution");
const { createMcpService } = require("./mcp");
const { createStudioServerApp } = require("./http");
const { CODES, KernelError } = require("../kernel/errors");

function validateServerSecrets() {
  const isDevInsecure = process.env.DATAAPI_DEV_INSECURE === "1";
  const isTest = process.env.NODE_ENV === "test";
  if (!isDevInsecure && !isTest) {
    const missing = [];
    if (!process.env.DATAAPI_SECRET_KEY) missing.push("DATAAPI_SECRET_KEY");
    if (!process.env.DATAAPI_PARAM_HASH_KEY) missing.push("DATAAPI_PARAM_HASH_KEY");
    if (missing.length > 0) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        `Production security requirements failed: missing required secret environment variables [${missing.join(", ")}]. Set these variables or run with DATAAPI_DEV_INSECURE=1 for local development.`
      );
    }
  }
}

function createStudioServer(options = {}) {
  validateServerSecrets();

  let store = options.store;
  if (!store) {
    if (options.storeConfig?.type === "sqlite" || (!options.storeConfig && process.env.NODE_ENV !== "test" && !options.ephemeral)) {
      const sqlitePath = options.storeConfig?.path || options.sqlitePath || "dataapi.sqlite";
      store = createSqliteStore(sqlitePath);
    } else {
      if (process.env.NODE_ENV !== "test" && !options.ephemeral) {
        console.warn("[WARN] Ephemeral memory store in use. Data will be lost on server restart.");
      }
      store = createMemoryStore();
    }
  }

  const identity = options.identity || createIdentityService(store);
  const publication = options.publication || createPublicationService(store);
  const datasources =
    options.datasources ||
    createDataSourceRegistry(store, {
      allowedHosts: options.allowedHosts,
      mockDatabases: options.mockDatabases,
      datasourceAdapters: options.datasourceAdapters
    });
  const execution = options.execution || createExecutionService({ store, identity, datasources });
  const mcp = options.mcp || createMcpService({ store, identity, execution });

  const app = createStudioServerApp({
    store,
    identity,
    publication,
    datasources,
    execution,
    mcp,
    options
  });

  return {
    app,
    store,
    identity,
    publication,
    datasources,
    execution,
    mcp,
    listen(port, host) {
      return new Promise((resolve) => {
        app.listen(port || 0, host || "127.0.0.1", () => {
          const addr = app.address();
          const actualPort = typeof addr === "object" ? addr.port : port;
          const url = `http://127.0.0.1:${actualPort}`;
          resolve({ port: actualPort, url, close: () => new Promise((r) => app.close(r)) });
        });
      });
    }
  };
}

module.exports = {
  createStudioServer,
  createMemoryStore,
  createIdentityService,
  createPublicationService,
  createDataSourceRegistry,
  createExecutionService,
  createMcpService
};
