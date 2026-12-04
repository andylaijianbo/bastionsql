"use strict";

/**
 * Test-only preload used by `pg-server-startup.test.js` to exercise the CLI's
 * real SIGINT/SIGTERM handler.
 *
 * On Windows a signal cannot be delivered to a Node signal listener (the OS
 * terminates the process instead), so the CLI's registered listener is invoked
 * through `process.emit`. The hook waits until a listener for the configured
 * signal exists, so it can never fire before the CLI has installed its handler.
 * Nothing in `src/` changes for the test: this file is only loaded with `-r`.
 *
 *   DATAAPI_CLI_TEST_SIGNAL=SIGTERM
 *   DATAAPI_CLI_TEST_SIGNAL_AFTER_MS=1000   (minimum wait before emitting)
 *   DATAAPI_CLI_TEST_SIGNAL_DEADLINE_MS=20000
 *   DATAAPI_CLI_TEST_SIGNAL_ON_LISTENING=1  (emit only after the real
 *       "Studio Server listening on" line is written)
 *
 * Why the flag exists: the CLI installs its signal handler *before* the first
 * await (so a signal during initialisation cancels the start instead of being
 * lost). A fixed wall-clock delay therefore races real startup time: on a slow
 * or busy host the signal can arrive while initialisation is still running, and
 * the process then shuts down cleanly without ever printing its listening line.
 * With the flag the signal follows the same real evidence the test waits for,
 * while the minimum wait and the listener check still apply.
 */

const signal = process.env.DATAAPI_CLI_TEST_SIGNAL;
if (signal === "SIGINT" || signal === "SIGTERM") {
  const afterMs = Number.parseInt(process.env.DATAAPI_CLI_TEST_SIGNAL_AFTER_MS || "0", 10);
  const deadlineMs = Number.parseInt(process.env.DATAAPI_CLI_TEST_SIGNAL_DEADLINE_MS || "20000", 10);
  const startedAt = Date.now();
  const minWait = Number.isFinite(afterMs) ? afterMs : 0;
  const onListening = process.env.DATAAPI_CLI_TEST_SIGNAL_ON_LISTENING === "1";
  let listening = !onListening;

  if (onListening) {
    // Test-only observation of this process's own stdout; the CLI is never
    // modified for the test.
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, encoding, callback) => {
      const text = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : "";
      if (text.includes("Studio Server listening on ")) listening = true;
      return originalWrite(chunk, encoding, callback);
    };
  }

  const poll = setInterval(() => {
    const readyToSignal = Date.now() - startedAt >= minWait;
    const hasListener = process.listenerCount(signal) > 0;
    const pastDeadline = Date.now() - startedAt > deadlineMs;
    if ((readyToSignal && hasListener && listening) || pastDeadline) {
      clearInterval(poll);
      try {
        process.emit(signal);
      } catch (error) {
        console.error(`[cli-signal-inject] ${error && error.stack ? error.stack : error}`);
      }
    }
  }, 25);
}
