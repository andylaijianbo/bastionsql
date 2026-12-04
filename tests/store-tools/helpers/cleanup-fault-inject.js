"use strict";

/**
 * Test-only preload (review-176): makes the removal of the backup helper's own
 * private dump directory fail on purpose, so the CLI's "written but not cleaned
 * up" report can be observed against a real dump. It only runs when the test
 * sets the environment variable, and it touches nothing in `src/`.
 */

const fs = require("node:fs");
const path = require("node:path");

const marker = process.env.DATAAPI_STORE_TOOLS_TEST_CLEANUP_FAULT;

if (marker) {
  const realRmSync = fs.rmSync;
  fs.rmSync = (target, options) => {
    if (typeof target === "string" && path.basename(target).startsWith(marker)) {
      const error = new Error("injected cleanup fault");
      error.code = "EACCES";
      throw error;
    }
    return realRmSync(target, options);
  };
}
