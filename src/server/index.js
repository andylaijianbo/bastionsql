const { createMemoryStore } = require("./store");
const { createIdentityService } = require("./identity");
const { createPublicationService } = require("./publication");
const { createDataSourceRegistry } = require("./datasource");
const { createExecutionService } = require("./execution");
const { createMcpService } = require("./mcp");
const { createStudioServerApp } = require("./http");

function createStudioServer(options = {}) {
  const store = options.store || createMemoryStore();
  const identity = options.identity || createIdentityService(store);
  const publication = options.publication || createPublicationService(store);
  const datasources = options.datasources || createDataSourceRegistry(store);
  const execution = options.execution || createExecutionService({ store, identity, datasources });
  const mcp = options.mcp || createMcpService({ store, identity, execution });

  const app = createStudioServerApp({
    store,
    identity,
    publication,
    datasources,
    execution,
    mcp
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
