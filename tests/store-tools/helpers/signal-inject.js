"use strict";

/**
 * Test-only preload: Windows cannot deliver a POSIX SIGINT/SIGTERM to a child
 * process, so this raises the same process signal event the CLI's own handler
 * receives. It only runs when the test sets the environment variable, and it
 * touches nothing in `src/`.
 */

const signal = process.env.DATAAPI_STORE_TOOLS_TEST_SIGNAL;
const afterMs = Number.parseInt(process.env.DATAAPI_STORE_TOOLS_TEST_SIGNAL_AFTER_MS || "0", 10);

if (signal === "SIGINT" || signal === "SIGTERM") {
  const timer = setTimeout(() => {
    process.emit(signal);
  }, Number.isFinite(afterMs) ? afterMs : 0);
  if (timer.unref) timer.unref();
}
