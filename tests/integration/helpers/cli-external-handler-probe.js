"use strict";

/**
 * Test-only preload used by `pg-server-startup.test.js`.
 *
 * Registers a caller-owned SIGINT/SIGTERM handler *before* the CLI does and
 * reports, at exit, how many listeners remain and whether the caller's own
 * handlers survived. This proves the CLI removes only its own listeners.
 */

const fs = require("node:fs");
const mark = (text) => fs.writeSync(2, `[ext] ${text}\n`);

const externalSigint = () => {};
const externalSigterm = () => {};
process.on("SIGINT", externalSigint);
process.on("SIGTERM", externalSigterm);

process.on("exit", () => {
  mark(
    [
      `exit sigint=${process.listenerCount("SIGINT")}`,
      `sigterm=${process.listenerCount("SIGTERM")}`,
      `own-sigint=${process.listeners("SIGINT").includes(externalSigint)}`,
      `own-sigterm=${process.listeners("SIGTERM").includes(externalSigterm)}`
    ].join(" ")
  );
});
