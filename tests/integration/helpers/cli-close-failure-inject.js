"use strict";

/**
 * Test-only preload used by `pg-server-startup.test.js`.
 *
 * It wraps the real `createStudioServer` so the returned instance performs its
 * real shutdown and then reports a failure. This is how the CLI's "closure was
 * not confirmed" path is exercised with a real server object; nothing in
 * `src/` changes for the test (it is only loaded with `-r`).
 */

const path = require("node:path");

const target = path.resolve(__dirname, "../../../src/server/index.js");
const serverModule = require(target);
const originalCreate = serverModule.createStudioServer;

serverModule.createStudioServer = function createStudioServerWithFixtureCloseFailure(...args) {
  const instance = originalCreate.apply(this, args);
  const originalClose = instance.close.bind(instance);
  instance.close = async function closeWithFixtureFailure() {
    // The real close runs first, so this models a shutdown that released the
    // resources but could not confirm it.
    await originalClose();
    const error = new Error("fixture close failure after a real close");
    error.code = "FIXTURE_CLOSE_FAILURE";
    throw error;
  };
  return instance;
};
