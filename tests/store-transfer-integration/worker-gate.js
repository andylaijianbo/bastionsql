"use strict";

/**
 * review-167 private preload: prove THIS run's real export worker was spawned,
 * then deliver a real process signal only when the parent's gate file appears.
 *
 * It observes `child_process.spawn` and records, for the worker whose entry is
 * `export-worker.js` and whose `--file` matches this run's expected SQLite
 * source, the real pid and entry (and the later real close/error). It never
 * replaces the worker, fakes a close/exit/SQL result, or forces an exit.
 *
 * The signal is the same `process.emit("SIGINT"/"SIGTERM")` the accepted
 * store-tools preload uses, so the CLI's own real handler runs.
 */

const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");

const gateDir = process.env.DATAAPI_XFER_WORKER_GATE;
const expectedSource = process.env.DATAAPI_XFER_WORKER_SOURCE;
const signal = process.env.DATAAPI_XFER_TEST_SIGNAL;
const signalGate = process.env.DATAAPI_XFER_TEST_SIGNAL_GATE;

function writeAtomic(file, value) {
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value), { encoding: "utf8" });
  fs.renameSync(temp, file);
}

if (typeof gateDir === "string" && gateDir.length > 0 && typeof expectedSource === "string" && expectedSource.length > 0) {
  const realSpawn = childProcess.spawn;
  childProcess.spawn = function spawnObservedByWorkerGate(...spawnArgs) {
    const child = realSpawn.apply(this, spawnArgs);
    try {
      const list = Array.isArray(spawnArgs[1]) ? spawnArgs[1] : [];
      const entry = list.find((value) => typeof value === "string" && value.endsWith("export-worker.js"));
      const fileIndex = list.indexOf("--file");
      const file = fileIndex >= 0 ? list[fileIndex + 1] : null;
      if (entry && file === expectedSource) {
        const record = { pid: child.pid, entry: path.resolve(entry), file, command: spawnArgs[0] };
        writeAtomic(path.join(gateDir, "spawned.json"), record);
        child.once("close", (code, closeSignal) => {
          writeAtomic(path.join(gateDir, "closed.json"), { pid: child.pid, code, signal: closeSignal });
        });
        child.once("error", (error) => {
          writeAtomic(path.join(gateDir, "worker-error.json"), {
            pid: child.pid,
            code: error && error.code,
            message: error && error.message ? String(error.message) : String(error)
          });
        });
      }
    } catch (error) {
      writeAtomic(path.join(gateDir, "gate-error.json"), { message: String(error && error.message) });
    }
    return child;
  };
}

if ((signal === "SIGINT" || signal === "SIGTERM") && typeof signalGate === "string" && signalGate.length > 0) {
  const timer = setInterval(() => {
    if (!fs.existsSync(signalGate)) return;
    clearInterval(timer);
    process.emit(signal);
  }, 10);
  // The CLI's own pending work keeps the loop alive; this preload never keeps a
  // finished process alive on its own.
  if (timer.unref) timer.unref();
}
