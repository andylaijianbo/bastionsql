"use strict";

/**
 * Test-only preload for `pg-identity-races.test.js`.
 *
 * Two different real `dataapi server bootstrap` processes must reach the real
 * `serverInstance.identity.bootstrapAdmin()` entry point at the same moment.
 * This preload wraps that entry point on the real server object: the child
 * publishes a ready marker, waits for a gate file, and only then calls the
 * original method. The real method runs unchanged against the real PostgreSQL
 * store; nothing inside `src/` knows this file exists.
 *
 * Markers live in `DATAAPI_RACE_DIR`. `DATAAPI_RACE_ROLE` names this child
 * (`a` / `b`). `DATAAPI_RACE_GATE_MS` bounds the wait so a missing sibling can
 * never leave the gate held forever. No raw token or connection secret is ever
 * written to these marker files or to the child's streams by this preload.
 *
 * The gate wait is a *referenced* bounded timer. If the gate is not released
 * within the bound the child records `*.gate-timeout` and throws a real Error;
 * it never falls through into a real bootstrap that would hide an unmet
 * barrier behind a plausible success. The Error is deliberately raised as a
 * normal failure so the CLI's own failure path runs and really closes the store
 * it already created (the 106 initialisation cleanup), instead of a forced
 * `process.exit` that would fake resource completion.
 *
 * The preload also marks `*.close.called` when the real `instance.close()` runs,
 * so the gate-failure test can prove the CLI failure path closed its own store.
 */

const fs = require("node:fs");
const path = require("node:path");

const directory = process.env.DATAAPI_RACE_DIR;
const role = process.env.DATAAPI_RACE_ROLE || "child";
const gateMs = Number.parseInt(process.env.DATAAPI_RACE_GATE_MS || "60000", 10);
const timeoutMs = Number.isFinite(gateMs) && gateMs > 0 ? gateMs : 60000;

function markerPath(suffix) {
  return path.join(directory, `${role}.${suffix}`);
}

function writeMarker(suffix, content = String(process.pid)) {
  // Write-then-rename: `writeFileSync` truncates on open, so a marker would be
  // observable in an empty state before its content landed. The rename makes
  // the complete marker appear atomically for the parent's existence poll.
  const finalPath = markerPath(suffix);
  const tempPath = `${finalPath}.tmp`;
  fs.writeFileSync(tempPath, content, { encoding: "utf8" });
  fs.renameSync(tempPath, finalPath);
}

/**
 * Referenced bounded sleep. Not unref'd: while the gate wait is the only
 * pending work, an unreferenced timer could be cancelled by an idle event loop
 * and the gate would never be evaluated.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForGate(deadline) {
  while (Date.now() < deadline) {
    if (fs.existsSync(path.join(directory, "gate"))) return true;
    await sleep(15);
  }
  return false;
}

async function blockBeforeBootstrap(deadline) {
  writeMarker("ready");
  const released = await waitForGate(deadline);
  if (!released) {
    // The barrier was never satisfied: this child must fail.
    writeMarker("gate-timeout", "gate not released");
    const error = new Error(`identity race gate was not released within ${timeoutMs}ms`);
    error.code = "DATAAPI_RACE_GATE_TIMEOUT";
    throw error;
  }
  writeMarker("entered");
}

if (typeof directory === "string" && directory.length > 0) {
  const serverModule = require(path.resolve(__dirname, "../../../src/server/index.js"));
  const originalCreate = serverModule.createStudioServer;

  serverModule.createStudioServer = function createStudioServerWithIdentityBarrier(...args) {
    const instance = originalCreate.apply(this, args);
    if (!instance || !instance.identity || typeof instance.identity.bootstrapAdmin !== "function") {
      return instance;
    }

    // Prove the CLI's own failure path really closes the store it built.
    if (typeof instance.close === "function") {
      const originalClose = instance.close.bind(instance);
      let closeMarked = false;
      instance.close = async function closeWithMarker(...closeArgs) {
        if (!closeMarked) {
          closeMarked = true;
          writeMarker("close.called", "close");
        }
        return originalClose(...closeArgs);
      };
    }

    const originalBootstrap = instance.identity.bootstrapAdmin.bind(instance.identity);
    const deadline = Date.now() + timeoutMs;
    let barrierUsed = false;
    instance.identity.bootstrapAdmin = async function bootstrapAdminAfterBarrier(...bootstrapArgs) {
      if (!barrierUsed) {
        barrierUsed = true;
        await blockBeforeBootstrap(deadline);
      }
      return originalBootstrap(...bootstrapArgs);
    };
    return instance;
  };
}
