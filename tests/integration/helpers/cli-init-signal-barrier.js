"use strict";

/**
 * Test-only preload used by `pg-server-startup.test.js`.
 *
 * It makes the first `store.accounts.list()` (the CLI's first asynchronous
 * initialisation step) wait on a controlled barrier, and marks every close call
 * on stderr. That is how the "signal during initialisation" path is exercised
 * with a real server object; nothing in `src/` changes for the test.
 *
 *   DATAAPI_CLI_TEST_BARRIER_MS=3000   how long the barrier holds (default 3000)
 */

const fs = require("node:fs");
const path = require("node:path");

const target = path.resolve(__dirname, "../../../src/server/index.js");
const serverModule = require(target);
const originalCreate = serverModule.createStudioServer;
const barrierMs = Number.parseInt(process.env.DATAAPI_CLI_TEST_BARRIER_MS || "3000", 10);
const mark = (text) => fs.writeSync(2, `[fixture] ${text}\n`);

// Observable proof that the CLI removed only its own signal listeners before
// the process ended.
process.on("exit", () => {
  mark(`exit sigint-listeners=${process.listenerCount("SIGINT")} sigterm-listeners=${process.listenerCount("SIGTERM")}`);
});

serverModule.createStudioServer = function createStudioServerWithInitBarrier(...args) {
  const instance = originalCreate.apply(this, args);

  const originalClose = instance.close.bind(instance);
  instance.close = async function closeWithMarker() {
    mark("close called");
    return originalClose();
  };

  const originalList = instance.store.accounts.list.bind(instance.store.accounts);
  let barrierUsed = false;
  instance.store.accounts.list = async function listWithBarrier(...listArgs) {
    if (!barrierUsed) {
      barrierUsed = true;
      mark("init barrier engaged");
      await new Promise((resolve) => setTimeout(resolve, Number.isFinite(barrierMs) ? barrierMs : 3000));
      mark("init barrier released");
    }
    const result = await originalList(...listArgs);
    mark(`list returned n=${Array.isArray(result) ? result.length : "?"}`);
    return result;
  };

  const originalBootstrap = instance.identity.bootstrapAdmin.bind(instance.identity);
  instance.identity.bootstrapAdmin = async function bootstrapWithMarker(...bootstrapArgs) {
    mark("bootstrap called");
    return originalBootstrap(...bootstrapArgs);
  };

  const originalListen = instance.listen.bind(instance);
  instance.listen = async function listenWithMarker(...listenArgs) {
    mark("listen called");
    return originalListen(...listenArgs);
  };

  return instance;
};
