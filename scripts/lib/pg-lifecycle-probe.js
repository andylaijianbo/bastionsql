#!/usr/bin/env node
"use strict";

/**
 * Bounded diagnostic probe for the PostgreSQL test harness.
 *
 * Runs a short lifecycle sequence against real binaries and then lets the process
 * end naturally: it never calls process.exit(). A `beforeExit` marker proves the
 * event loop drained, which is what tests use to detect leaked timers, sockets or
 * library promises.
 *
 * Output markers:
 *   PROBE_ACTIVE <json>       active resources right after the sequence
 *   PROBE_RESULTS <values>    outcome of each step
 *   PROBE_BEFORE_EXIT         event loop drained
 */

const { startEmbeddedPostgres } = require("./postgres-harness");

async function main() {
  const results = [];

  const instance = await startEmbeddedPostgres();
  await instance.stop();
  results.push("start-stop");

  let cancelled = false;
  try {
    await startEmbeddedPostgres({ shouldCancel: () => true });
  } catch (error) {
    cancelled = Boolean(error.cancelled && error.tempDirRemoved);
  }
  results.push(`cancel:${cancelled}`);

  let probeLimited = false;
  try {
    await startEmbeddedPostgres({ probeTimeoutMs: 500, probe: () => new Promise(() => {}) });
  } catch (error) {
    probeLimited = Boolean(error.probeTimeout && error.tempDirRemoved);
  }
  results.push(`probe:${probeLimited}`);

  const active = typeof process.getActiveResourcesInfo === "function" ? process.getActiveResourcesInfo() : [];
  console.log(`PROBE_ACTIVE ${JSON.stringify(active)}`);
  console.log(`PROBE_RESULTS ${results.join(",")}`);
}

process.on("beforeExit", () => {
  console.log("PROBE_BEFORE_EXIT");
});

main().catch((error) => {
  console.error(`PROBE_ERROR ${error && error.stack ? error.stack : error}`);
  process.exitCode = 1;
});
